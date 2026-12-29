import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { z } from "zod";

export const WORKSPACE_DIR = path.resolve(process.env.WORKSPACE_DIR || "/workspace");
const HOME_DIR = process.env.HOME || "/root";
const BG_DIR = process.env.BG_DIR || "/tmp/alpine-connector-bg";
const MAX_OUTPUT_CHARS = 200_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;

// Claude обрывает вызов инструмента примерно через 240 с, поэтому отвечаем раньше.
const MAX_EXEC_TIMEOUT_S = 230;

const bgProcesses = new Map();

function ok(text) {
  return { content: [{ type: "text", text }] };
}

function fail(text) {
  return { content: [{ type: "text", text }], isError: true };
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function clip(text, max = MAX_OUTPUT_CHARS) {
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max)}\n…[обрезано ${omitted} символов]`;
}

function tail(text, max = 50_000) {
  if (text.length <= max) return text;
  return `…[показаны последние ${max} символов из ${text.length}]\n${text.slice(-max)}`;
}

export function expandPath(input = ".") {
  let p = String(input ?? ".");
  if (p === "~") p = HOME_DIR;
  else if (p.startsWith("~/")) p = path.join(HOME_DIR, p.slice(2));
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(WORKSPACE_DIR, p);
}

function resolveCwd(cwd) {
  const dir = expandPath(cwd || WORKSPACE_DIR);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new Error(`Рабочая директория не существует: ${dir}`);
  }
  if (!stat.isDirectory()) throw new Error(`Это не директория: ${dir}`);
  return dir;
}

// С detachOnTimeout команда по истечении timeoutMs не убивается, а уходит в фон.
function runCommand({ command, cwd, timeoutMs, env, detachOnTimeout = false }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let workdir;
    try {
      workdir = resolveCwd(cwd);
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: "",
        stderr: errorMessage(err),
        timedOut: false,
        durationMs: 0,
        cwd: cwd || WORKSPACE_DIR,
        error: true,
      });
      return;
    }

    const mergedEnv = { ...process.env, ...(env || {}) };
    let child;
    try {
      child = spawn("/bin/sh", ["-c", command], {
        cwd: workdir,
        env: mergedEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: "",
        stderr: errorMessage(err),
        timedOut: false,
        durationMs: Date.now() - startedAt,
        cwd: workdir,
        error: true,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let background = null;

    const appendLog = (chunk) => {
      try {
        fs.appendFileSync(background.logFile, chunk);
      } catch (err) {
        background.error = errorMessage(err);
      }
    };

    const moveToBackground = () => {
      const id = crypto.randomBytes(4).toString("hex");
      const logFile = path.join(BG_DIR, `${id}.log`);
      try {
        fs.mkdirSync(BG_DIR, { recursive: true });
        fs.writeFileSync(logFile, stdout + stderr);
      } catch (err) {
        stderr += `\nНе удалось создать лог фонового процесса: ${errorMessage(err)}`;
        return false;
      }
      background = {
        id,
        name: null,
        pid: child.pid,
        command,
        cwd: workdir,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: null,
        logFile,
        running: true,
        exitCode: null,
        signal: null,
        error: null,
      };
      bgProcesses.set(id, background);
      child.unref();
      return true;
    };

    const kill = () => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    };

    const timer = setTimeout(() => {
      if (!detachOnTimeout) return kill();
      // Оболочка уже вышла, но вывод держит отвязанный процесс: отдаём результат.
      if (child.exitCode !== null || child.signalCode !== null) {
        return finish({ exitCode: child.exitCode ?? 128, signal: child.signalCode });
      }
      if (!moveToBackground()) return kill();
      finish({ exitCode: null, signal: null, backgroundId: background.id });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (background) return appendLog(chunk);
      if (stdout.length < MAX_OUTPUT_CHARS * 2) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (background) return appendLog(chunk);
      if (stderr.length < MAX_OUTPUT_CHARS * 2) stderr += chunk.toString("utf8");
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        cwd: workdir,
        durationMs: Date.now() - startedAt,
        timedOut,
        stdout,
        stderr,
        ...result,
      });
    };

    child.on("exit", (code, signal) => {
      if (!background) return;
      background.running = false;
      background.exitCode = code;
      background.signal = signal || null;
      background.endedAt = new Date().toISOString();
      appendLog(`\n[процесс завершён: ${signal ? `signal ${signal}` : `exit code ${code}`}]\n`);
    });

    child.on("error", (err) => {
      finish({ exitCode: -1, signal: null, stderr: `${stderr}${errorMessage(err)}` });
    });

    child.on("close", (code, signal) => {
      finish({
        exitCode: code ?? (signal ? 128 : -1),
        signal: signal || null,
      });
    });
  });
}

function formatExecResult(result) {
  const lines = [];
  lines.push(`cwd: ${result.cwd}`);
  if (result.backgroundId) {
    lines.push(`Команда ещё выполняется и переведена в фон, id=${result.backgroundId}. Она не прервана.`);
    lines.push("Не запускай её повторно: проверяй bg_output, пока running не станет false.");
  } else {
    lines.push(`exit code: ${result.exitCode}${result.signal ? ` (signal ${result.signal})` : ""}`);
  }
  if (result.timedOut) lines.push("ВНИМАНИЕ: превышен таймаут, процесс убит");
  lines.push(`duration: ${result.durationMs} ms`);
  lines.push("");
  lines.push("--- stdout ---");
  lines.push(result.stdout ? clip(result.stdout) : "(пусто)");
  lines.push("");
  lines.push("--- stderr ---");
  lines.push(result.stderr ? clip(result.stderr) : "(пусто)");
  return lines.join("\n");
}

function startBackground({ command, name, cwd, env }) {
  const workdir = resolveCwd(cwd);
  fs.mkdirSync(BG_DIR, { recursive: true });
  const id = crypto.randomBytes(4).toString("hex");
  const logFile = path.join(BG_DIR, `${id}.log`);
  const fd = fs.openSync(logFile, "a");
  let child;
  try {
    child = spawn("/bin/sh", ["-c", command], {
      cwd: workdir,
      env: { ...process.env, ...(env || {}) },
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }

  const entry = {
    id,
    name: name || null,
    pid: child.pid,
    command,
    cwd: workdir,
    startedAt: new Date().toISOString(),
    endedAt: null,
    logFile,
    running: true,
    exitCode: null,
    signal: null,
    error: null,
  };

  child.on("error", (err) => {
    entry.running = false;
    entry.error = errorMessage(err);
    entry.endedAt = new Date().toISOString();
  });
  child.on("exit", (code, signal) => {
    entry.running = false;
    entry.exitCode = code;
    entry.signal = signal || null;
    entry.endedAt = new Date().toISOString();
  });
  child.unref();

  bgProcesses.set(id, entry);
  return entry;
}

function serializeBg(entry) {
  return {
    id: entry.id,
    name: entry.name,
    pid: entry.pid,
    running: entry.running,
    exitCode: entry.exitCode,
    signal: entry.signal,
    error: entry.error,
    command: entry.command,
    cwd: entry.cwd,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    logFile: entry.logFile,
  };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function registerTools(server) {
  server.registerTool(
    "exec",
    {
      title: "Выполнить shell-команду в Alpine Linux",
      description:
        "Выполняет команду через /bin/sh -c в реальном Alpine Linux контейнере. " +
        "Можно всё: apk add, git, python3, node, curl, компиляция, скрипты. " +
        "Команда не интерактивная (stdin закрыт). " +
        "Команда, не успевшая за timeout, не убивается, а уходит в фон: результат забирай через bg_output по id. " +
        "ВАЖНО: контейнер перезапускается при редеплое Railway; сохраняй важные файлы в /workspace (если подключён volume).",
      inputSchema: {
        command: z.string().min(1).describe("Shell-команда для выполнения"),
        cwd: z.string().optional().describe("Рабочая директория (по умолчанию /workspace)"),
        timeout: z
          .number()
          .int()
          .min(1)
          .max(600)
          .optional()
          .describe(`Сколько секунд ждать результат перед переводом в фон (по умолчанию 60, не больше ${MAX_EXEC_TIMEOUT_S})`),
        env: z.record(z.string()).optional().describe("Дополнительные переменные окружения"),
      },
    },
    async ({ command, cwd, timeout, env }) => {
      const result = await runCommand({
        command,
        cwd,
        timeoutMs: Math.min(timeout ?? 60, MAX_EXEC_TIMEOUT_S) * 1000,
        env,
        detachOnTimeout: true,
      });
      if (result.error || result.timedOut) {
        return { content: [{ type: "text", text: formatExecResult(result) }], isError: true };
      }
      return ok(formatExecResult(result));
    }
  );

  server.registerTool(
    "exec_background",
    {
      title: "Запустить фоновый процесс",
      description:
        "Запускает долгоживущую команду в фоне (сервер, watcher, sleep и т.п.). " +
        "Возвращает id, pid и путь к лог-файлу. stdout и stderr пишутся в лог. " +
        "Управление: bg_list, bg_output, bg_kill.",
      inputSchema: {
        command: z.string().min(1).describe("Команда для запуска в фоне"),
        name: z.string().optional().describe("Человекочитаемое имя процесса"),
        cwd: z.string().optional().describe("Рабочая директория (по умолчанию /workspace)"),
        env: z.record(z.string()).optional().describe("Дополнительные переменные окружения"),
      },
    },
    async ({ command, name, cwd, env }) => {
      try {
        const entry = startBackground({ command, name, cwd, env });
        return ok(
          `Фоновый процесс запущен:\n${JSON.stringify(serializeBg(entry), null, 2)}`
        );
      } catch (err) {
        return fail(`Не удалось запустить процесс: ${errorMessage(err)}`);
      }
    }
  );

  server.registerTool(
    "bg_list",
    {
      title: "Список фоновых процессов",
      description: "Показывает все запущенные через exec_background процессы и их статус.",
      inputSchema: {},
    },
    async () => {
      if (bgProcesses.size === 0) return ok("Фоновых процессов нет.");
      const list = [...bgProcesses.values()].map((entry) => {
        const alive = entry.running && isPidAlive(entry.pid);
        return { ...serializeBg(entry), running: alive };
      });
      return ok(JSON.stringify(list, null, 2));
    }
  );

  server.registerTool(
    "bg_output",
    {
      title: "Вывод фонового процесса",
      description: "Возвращает содержимое лог-файла фонового процесса (stdout + stderr).",
      inputSchema: {
        id: z.string().describe("ID процесса из exec_background / bg_list"),
        tail_chars: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .optional()
          .describe("Сколько последних символов вернуть (по умолчанию 50000)"),
      },
    },
    async ({ id, tail_chars }) => {
      const entry = bgProcesses.get(id);
      if (!entry) return fail(`Процесс с id=${id} не найден.`);
      let content = "";
      try {
        content = fs.readFileSync(entry.logFile, "utf8");
      } catch (err) {
        return fail(`Не удалось прочитать лог ${entry.logFile}: ${errorMessage(err)}`);
      }
      const status = {
        id: entry.id,
        name: entry.name,
        pid: entry.pid,
        running: entry.running && isPidAlive(entry.pid),
        exitCode: entry.exitCode,
        signal: entry.signal,
      };
      const text = content ? tail(content, tail_chars ?? 50_000) : "(лог пуст)";
      return ok(`status: ${JSON.stringify(status)}\n--- log ---\n${text}`);
    }
  );

  server.registerTool(
    "bg_kill",
    {
      title: "Остановить фоновый процесс",
      description: "Посылает сигнал фоновому процессу (всей группе процессов). По умолчанию SIGTERM.",
      inputSchema: {
        id: z.string().describe("ID процесса из exec_background / bg_list"),
        signal: z
          .enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"])
          .optional()
          .describe("Сигнал (по умолчанию SIGTERM)"),
      },
    },
    async ({ id, signal }) => {
      const entry = bgProcesses.get(id);
      if (!entry) return fail(`Процесс с id=${id} не найден.`);
      const sig = signal || "SIGTERM";
      try {
        process.kill(-entry.pid, sig);
      } catch {
        try {
          process.kill(entry.pid, sig);
        } catch (err) {
          return fail(`Не удалось отправить ${sig} процессу pid=${entry.pid}: ${errorMessage(err)}`);
        }
      }
      return ok(`Отправлен ${sig} процессу ${id} (pid=${entry.pid}).`);
    }
  );

  server.registerTool(
    "read_file",
    {
      title: "Прочитать файл",
      description:
        "Читает текстовый файл. Можно указать offset (номер первой строки, с 1) и limit (сколько строк). " +
        "Для бинарных файлов вернёт информацию вместо содержимого.",
      inputSchema: {
        path: z.string().min(1).describe("Путь к файлу (абсолютный или относительно /workspace; ~ = /root)"),
        offset: z.number().int().min(1).optional().describe("Номер первой строки (с 1)"),
        limit: z.number().int().min(1).max(5000).optional().describe("Сколько строк прочитать (по умолчанию 500)"),
      },
    },
    async ({ path: filePath, offset, limit }) => {
      try {
        const full = expandPath(filePath);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) return fail(`${full} — это директория. Используй list_dir.`);
        const fd = fs.openSync(full, "r");
        const size = Math.min(stat.size, MAX_READ_BYTES);
        const buffer = Buffer.alloc(size);
        try {
          fs.readSync(fd, buffer, 0, size, 0);
        } finally {
          fs.closeSync(fd);
        }
        const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
        if (probe.includes(0)) {
          return ok(
            `Бинарный файл: ${full}\nразмер: ${stat.size} байт\n` +
              "Содержимое не показано. Используй exec (например, file, xxd, cp, tar) для работы с ним."
          );
        }
        const text = buffer.toString("utf8");
        const lines = text.split(/\r?\n/);
        const start = (offset ?? 1) - 1;
        const count = limit ?? 500;
        const selected = lines.slice(start, start + count);
        const header =
          `Файл: ${full}\n` +
          `строк всего: ${lines.length}${stat.size > MAX_READ_BYTES ? ` (прочитаны первые ${MAX_READ_BYTES} байт)` : ""}\n` +
          `показаны строки ${start + 1}–${Math.min(start + selected.length, lines.length)}\n` +
          `---`;
        return ok(`${header}\n${selected.join("\n")}`);
      } catch (err) {
        return fail(`Не удалось прочитать ${filePath}: ${errorMessage(err)}`);
      }
    }
  );

  server.registerTool(
    "write_file",
    {
      title: "Записать файл",
      description:
        "Создаёт или перезаписывает файл (или дописывает в конец при append=true). " +
        "Родительские директории создаются автоматически.",
      inputSchema: {
        path: z.string().min(1).describe("Путь к файлу (абсолютный или относительно /workspace; ~ = /root)"),
        content: z.string().describe("Содержимое файла"),
        append: z.boolean().optional().describe("Дописать в конец вместо перезаписи (по умолчанию false)"),
      },
    },
    async ({ path: filePath, content, append }) => {
      try {
        const full = expandPath(filePath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        if (append) fs.appendFileSync(full, content, "utf8");
        else fs.writeFileSync(full, content, "utf8");
        const bytes = Buffer.byteLength(content, "utf8");
        return ok(`${append ? "Дописано" : "Записано"} ${bytes} байт в ${full}`);
      } catch (err) {
        return fail(`Не удалось записать ${filePath}: ${errorMessage(err)}`);
      }
    }
  );

  server.registerTool(
    "edit_file",
    {
      title: "Заменить текст в файле",
      description:
        "Точечная замена old_string на new_string в файле. " +
        "old_string должен встречаться ровно один раз, если replace_all=false. " +
        "Если old_string не найден или встречается несколько раз — вернёт ошибку, файл не изменится.",
      inputSchema: {
        path: z.string().min(1).describe("Путь к файлу"),
        old_string: z.string().min(1).describe("Текст, который нужно заменить"),
        new_string: z.string().describe("Новый текст"),
        replace_all: z.boolean().optional().describe("Заменить все вхождения (по умолчанию false)"),
      },
    },
    async ({ path: filePath, old_string, new_string, replace_all }) => {
      try {
        const full = expandPath(filePath);
        const text = fs.readFileSync(full, "utf8");
        const occurrences = text.split(old_string).length - 1;
        if (occurrences === 0) return fail(`old_string не найден в ${full}. Файл не изменён.`);
        if (occurrences > 1 && !replace_all) {
          return fail(
            `old_string встречается ${occurrences} раз в ${full}. Уточни контекст или установи replace_all=true. Файл не изменён.`
          );
        }
        const updated = replace_all
          ? text.split(old_string).join(new_string)
          : text.replace(old_string, new_string);
        fs.writeFileSync(full, updated, "utf8");
        return ok(`Файл ${full} обновлён (заменено вхождений: ${replace_all ? occurrences : 1}).`);
      } catch (err) {
        return fail(`Не удалось отредактировать ${filePath}: ${errorMessage(err)}`);
      }
    }
  );

  server.registerTool(
    "list_dir",
    {
      title: "Список файлов в директории",
      description: "Показывает содержимое директории (файлы, папки, размеры, права).",
      inputSchema: {
        path: z.string().optional().describe("Директория (по умолчанию /workspace; ~ = /root)"),
        all: z.boolean().optional().describe("Показывать скрытые файлы (по умолчанию true)"),
      },
    },
    async ({ path: dirPath, all }) => {
      try {
        const full = expandPath(dirPath || ".");
        const stat = fs.statSync(full);
        if (!stat.isDirectory()) return fail(`${full} — не директория.`);
        const includeHidden = all ?? true;
        const entries = fs.readdirSync(full, { withFileTypes: true });
        const filtered = includeHidden
          ? entries
          : entries.filter((entry) => !entry.name.startsWith("."));
        filtered.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        if (filtered.length === 0) return ok(`Директория ${full} пуста.`);
        const lines = filtered.map((entry) => {
          const entryPath = path.join(full, entry.name);
          let info = "";
          try {
            const s = fs.lstatSync(entryPath);
            const mode = (s.mode & 0o777).toString(8).padStart(3, "0");
            const kind = entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "-";
            const size = entry.isDirectory() ? "" : ` ${s.size}B`;
            info = ` ${kind}${mode}${size}`;
            if (entry.isSymbolicLink()) info += ` -> ${fs.readlinkSync(entryPath)}`;
          } catch {}
          return `${entry.isDirectory() ? "📁" : "📄"} ${entry.name}${info}`;
        });
        return ok(`Директория: ${full}\nВсего: ${filtered.length}\n---\n${lines.join("\n")}`);
      } catch (err) {
        return fail(`Не удалось прочитать директорию ${dirPath || "."}: ${errorMessage(err)}`);
      }
    }
  );

  server.registerTool(
    "system_info",
    {
      title: "Информация о системе",
      description: "Краткая информация об окружении: версия Alpine, ядро, пользователь, cwd, память, диск.",
      inputSchema: {},
    },
    async () => {
      const alpine = fs.existsSync("/etc/alpine-release")
        ? fs.readFileSync("/etc/alpine-release", "utf8").trim()
        : "unknown";
      const info = [
        `Alpine: ${alpine}`,
        `Node.js: ${process.version}`,
        `Платформа: ${os.platform()} ${os.arch()}`,
        `Пользователь: uid=${process.getuid?.() ?? "?"} gid=${process.getgid?.() ?? "?"} home=${HOME_DIR}`,
        `Workspace: ${WORKSPACE_DIR}`,
        `Время: ${new Date().toISOString()}`,
      ];
      const [uname, disk, mem] = await Promise.all([
        runCommand({ command: "uname -a", cwd: WORKSPACE_DIR, timeoutMs: 5000 }),
        runCommand({ command: "df -h /workspace / 2>/dev/null | head -10", cwd: WORKSPACE_DIR, timeoutMs: 5000 }),
        runCommand({ command: "free -h 2>/dev/null || cat /proc/meminfo | head -3", cwd: WORKSPACE_DIR, timeoutMs: 5000 }),
      ]);
      return ok(
        `${info.join("\n")}\n\n--- uname ---\n${uname.stdout.trim()}\n\n--- disk ---\n${disk.stdout.trim()}\n\n--- memory ---\n${mem.stdout.trim()}`
      );
    }
  );
}
