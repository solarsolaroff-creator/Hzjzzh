// Главная страница. mcpUrl приходит уже экранированным для HTML.
const TOOLS = [
  ["exec", "Любая shell-команда; долгая сама уходит в фон"],
  ["exec_background", "Долгие процессы и серверы в фоне"],
  ["bg_list · bg_output · bg_kill", "Статус, логи и остановка фоновых процессов"],
  ["read_file · write_file · edit_file", "Чтение, запись и точечная правка файлов"],
  ["list_dir", "Содержимое директории"],
  ["system_info", "Версия Alpine, память и диск"],
];

export function renderSite(mcpUrl) {
  return `<!doctype html>
<html lang="ru"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alpine Connector — Linux для Claude</title>
<style>
:root{--bg:#0d1117;--card:#161b22;--line:#2b313a;--text:#e6edf3;--muted:#9aa4b0;--accent:#58a6ff;--ok:#3fb950}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,sans-serif}
main{max-width:720px;margin:0 auto;padding:3.5rem 1.25rem}
h1{font-size:clamp(2rem,7vw,3rem);line-height:1.1;margin:.75rem 0}
h2{font-size:1.15rem;margin:2.75rem 0 .9rem}
p{color:var(--muted);margin:0}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;overflow-wrap:anywhere}
.status{display:inline-flex;align-items:center;gap:.5rem;font-size:.85rem;color:var(--muted)}
.dot{width:.55rem;height:.55rem;border-radius:50%;background:var(--ok)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px}
.url{display:flex;gap:.75rem;align-items:center;padding:.75rem .75rem .75rem 1rem;margin-top:1.75rem}
.url code{flex:1;min-width:0}
button{border:0;border-radius:8px;background:var(--accent);color:#0d1117;font:600 .9rem system-ui,sans-serif;padding:.6rem 1rem;cursor:pointer}
ol{margin:0;padding:1rem 1.25rem 1rem 2.5rem}
li{padding:.3rem 0}
dl{margin:0}
dl div{display:flex;flex-wrap:wrap;gap:.25rem 1rem;padding:.8rem 1rem;border-top:1px solid var(--line)}
dl div:first-child{border-top:0}
dt{flex:0 0 17rem}
dd{margin:0;color:var(--muted);flex:1 1 14rem}
footer{margin-top:2.75rem;font-size:.85rem}
</style></head><body><main>
<span class="status"><span class="dot"></span>Коннектор работает</span>
<h1>Настоящий Linux для Claude</h1>
<p>Alpine Connector даёт Claude shell, файлы и установку пакетов в контейнере Alpine Linux по протоколу MCP.</p>
<div class="card url"><code id="url">${mcpUrl}</code><button type="button" id="copy">Копировать</button></div>

<h2>Как подключить</h2>
<ol class="card">
<li>В Claude открой <b>Settings → Connectors → Add custom connector</b>.</li>
<li>Вставь адрес выше и нажми <b>Add</b>, затем <b>Connect</b>.</li>
<li>На странице входа введи <code>CONNECTOR_TOKEN</code>.</li>
</ol>

<h2>Что умеет</h2>
<dl class="card">
${TOOLS.map(([name, text]) => `<div><dt><code>${name}</code></dt><dd>${text}</dd></div>`).join("\n")}
</dl>

<footer><p>Владелец токена получает полный доступ к контейнеру. Никому его не передавай.</p></footer>
</main>
<script>
const button = document.getElementById("copy");
button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById("url").textContent);
    button.textContent = "Скопировано";
  } catch {
    getSelection().selectAllChildren(document.getElementById("url"));
    button.textContent = "Выделено";
  }
  setTimeout(() => (button.textContent = "Копировать"), 2000);
});
</script>
</body></html>`;
}
