# Alpine Connector

Remote **MCP-коннектор** для Claude (включая приложение на Android). Даёт Клоду доступ к **настоящему Alpine Linux** внутри Docker-контейнера на Railway: shell, файлы, установка пакетов, фоновые процессы.

Не симуляция: внутри контейнера реальный `alpine:3.22` с `sh`, `apk`, `git`, `python3`, `node`, `curl` и т.д.

## Что умеет

| Инструмент | Назначение |
|---|---|
| `exec` | Любая shell-команда (`/bin/sh -c`), cwd, env; долгая команда не убивается, а уходит в фон |
| `exec_background` | Запуск долгоживущих процессов в фоне (лог в файл) |
| `bg_list`, `bg_output`, `bg_kill` | Управление фоновыми процессами |
| `read_file`, `write_file`, `edit_file` | Чтение/запись/точечная замена в файлах |
| `list_dir` | Содержимое директории |
| `system_info` | Версия Alpine, ядро, диск, память |

Транспорт: **Streamable HTTP** (`POST /mcp`), OAuth 2.1 (dynamic client registration + PKCE) или Bearer-токен.

## Деплой на Railway

### 1. Загрузи код в репозиторий

Залей папку `alpine-connector` в GitHub-репозиторий (или примонтируй GitHub-репозиторий и запушь):

```bash
cd alpine-connector
git init
git add .
git commit -m "Alpine connector for Claude"
git branch -M main
git remote add origin https://github.com/ТВОЙ_ЛОГИН/alpine-connector.git
git push -u origin main
```

### 2. Создай сервис в Railway

1. [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub repo** → выбери репозиторий.
2. Railway сам подхватит `Dockerfile` (и `railway.toml`).
3. **Variables** → добавь:
   - `CONNECTOR_TOKEN` — секретный токен, например сгенерируй `openssl rand -hex 24`. Это пароль для входа в коннектор.
   - `PUBLIC_URL` — публичный адрес сервиса, например `https://alpine-connector-production.up.railway.app` (без `/` в конце). Можно не задавать — тогда адрес берётся из запроса, но с ним надёжнее.
   - `AUTH_STATE_FILE` — необязательно, по умолчанию `/tmp/alpine-connector-auth.json`.
   - `WORKSPACE_DIR` — необязательно, по умолчанию `/workspace`.
4. **Settings → Networking → Generate Domain** — получишь `https://<что-то>.up.railway.app`.
   Порт: `8080` (Railway передаёт свой `PORT`, сервер слушает его сам; если спросит target port — ставь `8080`).
   После генерации домена пропиши его в `PUBLIC_URL` и передеплой сервис.
5. **Volumes** (рекомендуется): добавь volume с mount path **`/workspace`**.
   Тогда файлы в `/workspace` переживут редеплой. Всё остальное (`/`, `/root`, установленные через `apk add` пакеты) живёт до редеплоя/перезапуска контейнера.

### 3. Проверь

Открой в браузере `https://<домен>/health` — должно быть:

```json
{"ok":true,"service":"alpine-connector","workspace":"/workspace"}
```

## Подключение в Claude (Android)

1. Claude → **Settings → Connectors → Add custom connector**.
2. Name: `Alpine Linux`.
3. URL: `https://<домен>/mcp`.
4. Оставь OAuth Client ID / Secret пустыми (клиент регистрируется автоматически).
5. **Add → Connect** — откроется страница «Alpine Connector», введи туда `CONNECTOR_TOKEN` из Railway Variables и нажми «Подключить».
6. В чате включи коннектор (иконка инструментов/коннекторов) — Клод сможет вызывать `exec` и остальные инструменты.

Если конкретная версия Claude не показывает OAuth-страницу, можно указать URL с токеном:
`https://<домен>/mcp?token=<CONNECTOR_TOKEN>`. Но OAuth удобнее и безопаснее (токен не светится в URL).

## Локальный запуск (для проверки)

```bash
docker build -t alpine-connector .
docker run --rm -p 8080:8080 \
  -e CONNECTOR_TOKEN=test-secret \
  -v alpine-workspace:/workspace \
  alpine-connector
```

Без Docker (если есть Node.js 20+ и Alpine/Linux):

```bash
npm ci --omit=dev
CONNECTOR_TOKEN=test-secret PORT=8080 node server.js
```

Проверка через curl:

```bash
curl -s http://localhost:8080/mcp \
  -H 'Authorization: Bearer test-secret' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Безопасность

- Коннектор даёт **полный root-доступ внутри контейнера** (и интернет из него). Кто знает `CONNECTOR_TOKEN` или получил OAuth-токен — тот управляет контейнером.
- Храни `CONNECTOR_TOKEN` только в Railway Variables, не коммить в git.
- Сменил `CONNECTOR_TOKEN` → переподключи коннектор в Claude (старые OAuth-токены продолжают жить до рестарта контейнера; чтобы сбросить сразу — Redeploy).
- OAuth-клиенты и токены хранятся в `/tmp/alpine-connector-auth.json` внутри контейнера (переживают рестарт процесса, но не редеплой).

## Структура

```
alpine-connector/
├── server.js        # Express, OAuth, MCP Streamable HTTP
├── tools.js         # MCP-инструменты (exec, файлы, фоновые процессы)
├── site.js          # Главная страница сайта
├── Dockerfile       # alpine:3.22 + Node.js + полезные пакеты
├── railway.toml     # конфиг сборки/деплоя Railway
├── package.json
└── README.md
```

## Частые вопросы

**Почему после редеплоя пропал пакет, установленный через `apk add`?**
Контейнер Railway эфемерный. Для постоянных пакетов добавь их в `Dockerfile` (секция `apk add`) и запушь. Файлы сохраняй в `/workspace` (с volume).

**Что с долгими командами?**
Если команда не успела за `timeout` (по умолчанию 60 с, не больше 230), `exec` переводит её в фон и возвращает id. Результат забирается через `bg_output`. Процесс живёт до перезапуска контейнера.

**Claude пишет «нужна авторизация» после редеплоя?**
Нажми Connect заново и введи `CONNECTOR_TOKEN` — OAuth-состояние в `/tmp` сбрасывается при редеплое.
