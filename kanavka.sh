#!/usr/bin/env bash
# «Канавка 2»: развёртывание и обслуживание в Яндекс Облаке.
# Запуск из Терминала macOS, из WSL (Ubuntu в Windows) или из Yandex Cloud Shell. Повторный запуск любой команды ничего не ломает.
#
#   ./kanavka.sh check                      — проверить, что всё готово к развёртыванию
#   ./kanavka.sh deploy                     — развернуть или обновить (создаёт недостающее, выкатывает новую версию)
#   ./kanavka.sh owner ЛОГИН [ИМЯ]          — создать владельца или задать ему новый пароль
#   ./kanavka.sh migrate --dry-run          — проверить перенос данных версии 1, ничего не записывая
#   ./kanavka.sh migrate --apply [--replace]— перенести данные версии 1 (--replace — перенести заново поверх)
#   ./kanavka.sh switch                     — переключить рабочий адрес (домен) на версию 2
#   ./kanavka.sh rollback                   — вернуть рабочий адрес на версию 1
#   ./kanavka.sh backup | backups           — сделать копию сейчас | список копий
#   ./kanavka.sh restore ИМЯ_КОПИИ          — восстановить данные из копии (с подтверждением)
#   ./kanavka.sh check-data                 — проверить целостность данных
#   ./kanavka.sh wipe [--reset-codes]       — стереть учёт и начать с нуля (сотрудники и ящики остаются)
#   ./kanavka.sh status | logs              — состояние | журнал работы за последний час
#   ./kanavka.sh popularity                 — обновить популярность Discogs для витрины (сама — каждый день)
#   ./kanavka.sh max                        — получать заказы в MAX лично (привязка к боту по коду)
set -Eeuo pipefail
cd "$(dirname "$0")"
HERE=$(pwd)
STATE="$HERE/state"
mkdir -p "$STATE"

say()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
ok()   { printf '    ✓ %s\n' "$*"; }
die()  { printf '\nОШИБКА: %s\n' "$*" >&2; exit 1; }
trap 'printf "\nОШИБКА: команда «%s» завершилась неудачно (строка %s). Подробности выше. Можно запустить ещё раз — уже сделанное повторно не делается.\n" "$BASH_COMMAND" "$LINENO" >&2' ERR

# ---------- настройки ----------
load_env() {
  if [ ! -f kanavka.env ]; then
    for old in "$HERE/../kanavka/cloud/cloud.env" "$HOME/kanavka/cloud/cloud.env"; do
      if [ -f "$old" ]; then
        say "Нашёл настройки версии 1: $old — переношу токен Discogs и часовой пояс в kanavka.env"
        cp kanavka.env.example kanavka.env
        for key in DISCOGS_TOKEN TZ_NAME FOLDER_ID APP_NAME; do
          val=$(grep -E "^[[:space:]]*$key=" "$old" | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' || true)
          if [ -n "$val" ]; then
            if grep -qE "^#?[[:space:]]*$key=" kanavka.env; then sed -E "s|^#?[[:space:]]*$key=.*|$key=$val|" kanavka.env > kanavka.env.tmp && mv kanavka.env.tmp kanavka.env; else echo "$key=$val" >> kanavka.env; fi
          fi
        done
        chmod 600 kanavka.env
        break
      fi
    done
  fi
  [ -f kanavka.env ] || { cp kanavka.env.example kanavka.env; chmod 600 kanavka.env; die "Создал файл kanavka.env. Откройте его (nano kanavka.env), впишите токен Discogs и запустите команду ещё раз."; }
  # читаем построчно: пробелы в значениях и переносы строк Windows не мешают
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# || "$line" != *=* ]] && continue
    key=${line%%=*}; val=${line#*=}
    key=$(echo "$key" | tr -d '[:space:]')
    val=${val#\"}; val=${val%\"}
    [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] && export "$key=$val"
  done < kanavka.env
  APP_NAME=${APP_NAME:-kanavka}
  TZ_NAME=${TZ_NAME:-Asia/Tomsk}
  BACKUP_KEEP=${BACKUP_KEEP:-30}
  FN="$APP_NAME-api"
  SA="$APP_NAME-sa"
  GW_MAIN="$APP_NAME"
  GW_TEST="${APP_NAME}2"
  GW_SHOP="${APP_NAME}-shop"
  TRIGGER="$APP_NAME-backup"
  LOGS="$APP_NAME-logs"
}

need_tools() {
  local missing=()
  for t in yc jq zip curl; do command -v "$t" >/dev/null 2>&1 || missing+=("$t"); done
  if [ ${#missing[@]} -gt 0 ]; then
    say "Не найдены программы: ${missing[*]}"
    [[ " ${missing[*]} " == *" yc "* ]] && say "  yc (консоль Яндекс Облака): curl -sSL https://storage.yandexcloud.net/yandexcloud-yc/install.sh | bash, затем exec -l \$SHELL и yc init"
    for t in jq zip curl; do
      if [[ " ${missing[*]} " == *" $t "* ]]; then
        if [ "$(uname)" = Darwin ]; then say "  $t: brew install $t   (Homebrew: https://brew.sh)"; else say "  $t: sudo apt-get update && sudo apt-get install -y $t"; fi
      fi
    done
    die "установите недостающие программы и запустите команду ещё раз"
  fi
}

folder() {
  FOLDER_ID=${FOLDER_ID:-$(yc config get folder-id 2>/dev/null || true)}
  [ -n "$FOLDER_ID" ] || die "не выбран каталог Яндекс Облака: выполните yc init (или впишите FOLDER_ID в kanavka.env)"
  BUCKET="$APP_NAME-backup-$FOLDER_ID"
}

yc_ok() {
  yc iam create-token >/dev/null 2>&1 || die "yc не авторизован или нет сети: выполните yc init (в Cloud Shell это уже сделано)"
}

fn_id()  { yc serverless function get --name "$FN" --folder-id "$FOLDER_ID" --format json 2>/dev/null | jq -r '.id // empty'; }
sa_id()  { yc iam service-account get --name "$SA" --folder-id "$FOLDER_ID" --format json 2>/dev/null | jq -r '.id // empty'; }
gw_json(){ yc serverless api-gateway get --name "$1" --folder-id "$FOLDER_ID" --format json 2>/dev/null || true; }

# Вызвать служебную команду функции. Данные — через временный файл (пароль не виден в списке процессов).
invoke() {
  local id; id=$(fn_id)
  [ -n "$id" ] || die "функция $FN ещё не создана: сначала ./kanavka.sh deploy"
  local f; f=$(mktemp); chmod 600 "$f"
  printf '%s' "$1" > "$f"
  local out
  if ! out=$(yc serverless function invoke --id "$id" --data-file "$f" 2>&1); then rm -f "$f"; say "$out"; die "вызов функции не удался"; fi
  rm -f "$f"
  printf '%s' "$out"
}
show() {  # показать ответ команды: текст для человека, иначе JSON
  local out="$1"
  if echo "$out" | jq -e . >/dev/null 2>&1; then
    if echo "$out" | jq -e '.text' >/dev/null 2>&1; then echo "$out" | jq -r '.text'; else echo "$out" | jq .; fi
    if echo "$out" | jq -e '.ok == false' >/dev/null 2>&1; then die "$(echo "$out" | jq -r '.error // "команда не выполнена"')"; fi
  else say "$out"; fi
}

# ---------- проверка ----------
cmd_check() {
  step "Программы"
  need_tools; ok "yc $(yc version 2>/dev/null | head -1), jq, zip, curl"
  step "Доступ к Яндекс Облаку"
  yc_ok; folder; ok "каталог $FOLDER_ID"
  step "Настройки kanavka.env"
  [ -n "${DISCOGS_TOKEN:-}" ] && ok "токен Discogs задан (${DISCOGS_TOKEN:0:4}…)" || say "    ! токен Discogs не задан: приложение будет работать без поиска на Discogs"
  ok "часовой пояс $TZ_NAME, имя ресурсов $APP_NAME, хранить копий: $BACKUP_KEEP"
  step "Файлы приложения"
  [ -f dist/function/index.js ] && [ -f dist/function/public/index.html ] || die "нет готовой сборки dist/function. Скачайте полный архив релиза или соберите: npm ci && npm run build"
  ok "сборка на месте: $(du -sh dist/function | cut -f1)"
  step "Ресурсы в облаке"
  if yc ydb database get "$APP_NAME" --folder-id "$FOLDER_ID" >/dev/null 2>&1; then ok "база YDB $APP_NAME есть"; else say "    · базы YDB $APP_NAME нет — deploy создаст"; fi
  [ -n "$(sa_id)" ] && ok "сервисный аккаунт $SA есть" || say "    · сервисного аккаунта $SA нет — deploy создаст"
  [ -n "$(fn_id)" ] && ok "функция $FN есть" || say "    · функции $FN нет — deploy создаст"
  local d; d=$(gw_json "$GW_MAIN" | jq -r '.domain // empty')
  [ -n "$d" ] && ok "рабочий шлюз $GW_MAIN: https://$d" || say "    · шлюза $GW_MAIN нет"
  say ""; say "Всё готово к ./kanavka.sh deploy"
}

# ---------- развёртывание ----------
cmd_deploy() {
  need_tools; yc_ok; folder
  [ -f dist/function/index.js ] || die "нет готовой сборки dist/function. Скачайте полный архив релиза или соберите: npm ci && npm run build"
  local version; version=$(jq -r .version package.json 2>/dev/null || echo 2)

  step "Сервисный аккаунт $SA"
  [ -n "$(sa_id)" ] || yc iam service-account create --name "$SA" --folder-id "$FOLDER_ID" >/dev/null
  SA_ID=$(sa_id)
  # postbox.sender — письма покупателю о заказе (Yandex Cloud Postbox); без включённой функции ничего не отправляется
  for role in ydb.editor storage.editor functions.functionInvoker logging.writer postbox.sender; do
    yc resource-manager folder add-access-binding "$FOLDER_ID" --role "$role" --subject "serviceAccount:$SA_ID" >/dev/null 2>&1 || true
  done
  ok "$SA_ID: роли ydb.editor, storage.editor, functions.functionInvoker, logging.writer, postbox.sender"

  step "База YDB $APP_NAME"
  yc ydb database get "$APP_NAME" --folder-id "$FOLDER_ID" >/dev/null 2>&1 || yc ydb database create "$APP_NAME" --serverless --folder-id "$FOLDER_ID" >/dev/null
  YDB=$(yc ydb database get "$APP_NAME" --folder-id "$FOLDER_ID" --format json | jq -r .endpoint)
  ok "$YDB"

  step "Бакет для резервных копий $BUCKET"
  yc storage bucket get "$BUCKET" >/dev/null 2>&1 || yc storage bucket create --name "$BUCKET" --folder-id "$FOLDER_ID" --max-size 1073741824 >/dev/null
  ok "закрытый бакет, до 1 ГБ"

  step "Журнал работы $LOGS"
  local lg="" try
  find_lg() { yc logging group list --folder-id "$FOLDER_ID" --format json 2>/dev/null | jq -r --arg n "$LOGS" '.[] | select(.name == $n) | .id' 2>/dev/null | head -1 || true; }
  lg=$(find_lg)
  for try in 1 2 3; do
    [ -z "$lg" ] || break
    yc logging group create --name "$LOGS" --folder-id "$FOLDER_ID" --retention-period 72h >/dev/null 2>&1 || true
    lg=$(find_lg)
    [ -n "$lg" ] || { say "    журнал пока не создаётся (сбой на стороне облака), пробую ещё раз… ($try)"; sleep 10; }
  done
  local LOG_OPTS=()
  if [ -n "$lg" ]; then
    LOG_OPTS=(--log-group-id "$lg" --min-log-level info)
    ok "$lg"
  else
    say "    ! отдельный журнал создать не удалось — функция будет писать в журнал каталога по умолчанию (на работу это не влияет)"
  fi

  if [ -n "${MAX_BOT_TOKEN:-}" ]; then
    step "Сертификат Минцифры для MAX"
    ru_ca dist/function/ru-ca.pem
  fi

  step "Ключ уведомлений"
  vapid_key

  step "Архив функции"
  mkdir -p build
  rm -f build/function.zip
  (cd dist/function && zip -qr -X ../../build/function.zip . -x package.json)
  local size; size=$(wc -c < build/function.zip | tr -d ' ')
  [ "$size" -lt 3500000 ] || die "архив функции больше 3,5 МБ ($size байт) — так загрузить нельзя"
  ok "build/function.zip, $((size / 1024)) КБ"

  step "Функция $FN"
  [ -n "$(fn_id)" ] || yc serverless function create --name "$FN" --folder-id "$FOLDER_ID" --description "Канавка 2: учёт пластинок" >/dev/null
  FN_ID=$(fn_id)
  local envs="YDB_CONNECTION_STRING=$YDB,TZ_NAME=$TZ_NAME,BACKUP_BUCKET=$BUCKET,BACKUP_KEEP=$BACKUP_KEEP,APP_VERSION=$version"
  [ -n "${DISCOGS_TOKEN:-}" ] && envs="$envs,DISCOGS_TOKEN=$DISCOGS_TOKEN"
  # заказы с сайта: бот MAX, адрес склада для ссылок в сообщениях, сайты с блоком каталога (через «;»: запятая в yc — разделитель)
  [ -n "${MAX_BOT_TOKEN:-}" ] && envs="$envs,MAX_BOT_TOKEN=$MAX_BOT_TOKEN"
  [ -n "${MAX_CHAT_ID:-}" ] && envs="$envs,MAX_CHAT_ID=$MAX_CHAT_ID"
  [ -n "${VAPID_KEY:-}" ] && envs="$envs,VAPID_KEY=$VAPID_KEY"
  envs="$envs,APP_URL=${APP_URL:-https://kanavka.store/sklad}"
  [ -n "${SHOP_ORIGINS:-}" ] && envs="$envs,SHOP_ORIGINS=$(echo "$SHOP_ORIGINS" | tr ',' ';')"
  [[ "$envs" == *$'\n'* ]] && die "в kanavka.env значение с переносом строки"
  yc serverless function version create \
    --function-id "$FN_ID" --runtime nodejs22 --entrypoint index.handler \
    --memory 512m --execution-timeout 300s \
    --service-account-id "$SA_ID" --source-path build/function.zip \
    --environment "$envs" \
    ${LOG_OPTS[@]+"${LOG_OPTS[@]}"} >/dev/null
  yc serverless function deny-unauthenticated-invoke --id "$FN_ID" >/dev/null 2>&1 || true
  ok "$FN_ID, версия приложения $version, вызывать могут только шлюз, таймер и вы"

  step "Таблицы и самопроверка базы"
  show "$(invoke '{"action":"setup"}')" >/dev/null
  local st; st=$(invoke '{"action":"selftest"}')
  echo "$st" | jq -e '.ok == true' >/dev/null 2>&1 || { show "$st"; die "самопроверка базы не прошла — домен не переключаю"; }
  ok "таблицы k2_* на месте; запись, чтение, транзакции и повторы при конфликтах работают ($(echo "$st" | jq -r '.ms') мс)"

  step "Ежедневная резервная копия (таймер $TRIGGER)"
  if ! yc serverless trigger get --name "$TRIGGER" --folder-id "$FOLDER_ID" >/dev/null 2>&1; then
    yc serverless trigger create timer --name "$TRIGGER" --folder-id "$FOLDER_ID" \
      --cron-expression '0 20 ? * * *' --payload backup \
      --invoke-function-id "$FN_ID" --invoke-function-service-account-id "$SA_ID" \
      --retry-attempts 2 --retry-interval 60s >/dev/null
  fi
  ok "каждый день в 20:00 UTC (03:00 по Томску), хранится $BACKUP_KEEP последних копий"

  step "Проверочный адрес (шлюз $GW_TEST)"
  local spec; spec=$(mktemp)
  sed -e "s/__FUNCTION_ID__/$FN_ID/g" -e "s/__SA_ID__/$SA_ID/g" cloud/api-gateway.yaml > "$spec"
  if [ -n "$(gw_json "$GW_TEST" | jq -r '.id // empty')" ]; then
    yc serverless api-gateway update --name "$GW_TEST" --folder-id "$FOLDER_ID" --spec "$spec" >/dev/null
  else
    yc serverless api-gateway create --name "$GW_TEST" --folder-id "$FOLDER_ID" --spec "$spec" >/dev/null
  fi
  rm -f "$spec"
  local test_domain; test_domain=$(gw_json "$GW_TEST" | jq -r .domain)
  ok "https://$test_domain"
  # если рабочий адрес уже переключён на версию 2 — обновлять его не нужно: шлюз всегда вызывает последнюю версию функции

  step "Витрина для покупателей (шлюз $GW_SHOP)"
  spec=$(mktemp)
  sed -e "s/__FUNCTION_ID__/$FN_ID/g" -e "s/__SA_ID__/$SA_ID/g" -e "s/__BUCKET__/$BUCKET/g" cloud/shop-gateway.yaml > "$spec"
  if [ -n "$(gw_json "$GW_SHOP" | jq -r '.id // empty')" ]; then
    yc serverless api-gateway update --name "$GW_SHOP" --folder-id "$FOLDER_ID" --spec "$spec" >/dev/null
  else
    yc serverless api-gateway create --name "$GW_SHOP" --folder-id "$FOLDER_ID" --spec "$spec" >/dev/null
  fi
  rm -f "$spec"
  local shop_domain; shop_domain=$(gw_json "$GW_SHOP" | jq -r .domain)
  ok "https://$shop_domain"
  # адрес витрины — в настройки (кнопка «Открыть витрину» в складе), если там ещё пусто
  invoke "$(jq -cn --arg u "https://$shop_domain" '{action:"shop-url", url:$u}')" >/dev/null || true

  step "Проверка"
  local hz=""
  for i in 1 2 3 4 5 6; do
    if hz=$(curl -fsS --max-time 30 "https://$test_domain/healthz" 2>/dev/null) && echo "$hz" | jq -e '.ok == true' >/dev/null 2>&1; then break; fi
    say "    ждём запуска… ($i)"; sleep 5; hz=""
  done
  [ -n "$hz" ] || die "проверочный адрес не отвечает: посмотрите ./kanavka.sh logs"
  ok "$hz"
  curl -fsS --max-time 30 -o /dev/null "https://$test_domain/" || die "главная страница не открывается"
  ok "приложение открывается"
  if curl -fsS --max-time 30 "https://$shop_domain/api/shop/catalog" 2>/dev/null | jq -e '.records' >/dev/null 2>&1; then ok "витрина отвечает: https://$shop_domain"; else say "    ! витрина пока не отвечает — проверьте через минуту: https://$shop_domain"; fi

  local users; users=$(invoke '{"action":"status"}' | jq -r '.users // 0')
  say ""
  say "Готово. Проверочный адрес склада: https://$test_domain"
  say "Витрина для покупателей: https://$shop_domain"
  if [ -z "${MAX_BOT_TOKEN:-}" ]; then
    say "Заказы с сайта видны во вкладке «Заказы». Чтобы бот присылал их вам в MAX — впишите MAX_BOT_TOKEN в kanavka.env, повторите deploy и выполните ./kanavka.sh max"
  elif [ -z "${MAX_CHAT_ID:-}" ] && ! invoke '{"action":"status"}' | jq -e '.max.to' >/dev/null 2>&1; then
    say "Бот MAX подключён. Чтобы заказы приходили вам лично — один раз выполните: ./kanavka.sh max"
  fi
  if [ "$users" = "0" ]; then
    say "Дальше:"
    say "  1) перенос данных версии 1:  ./kanavka.sh migrate --dry-run, затем ./kanavka.sh migrate --apply"
    say "     (или, если начинаете с нуля, — владелец: ./kanavka.sh owner ЛОГИН)"
    say "  2) проверьте приложение по проверочному адресу; 3) ./kanavka.sh switch — домен на версию 2"
  else
    local main_fn; main_fn=$(yc serverless api-gateway get-spec --name "$GW_MAIN" --folder-id "$FOLDER_ID" 2>/dev/null | grep -c "$FN_ID" || true)
    [ "$main_fn" != "0" ] && say "Рабочий адрес уже на версии 2 — обновление на нём действует сразу." || say "Рабочий адрес пока на версии 1. Когда проверите: ./kanavka.sh switch"
  fi
}

# ---------- служебные команды ----------
cmd_owner() {
  need_tools; yc_ok; folder
  local login="${1:-}" name="${2:-}"
  [ -n "$login" ] || die "укажите логин: ./kanavka.sh owner ЛОГИН [ИМЯ]"
  local p1 p2
  read -r -s -p "Пароль для $login (не меньше 8 символов): " p1; echo
  read -r -s -p "Повторите пароль: " p2; echo
  [ "$p1" = "$p2" ] || die "пароли не совпадают"
  [ ${#p1} -ge 8 ] || die "пароль короче 8 символов"
  local data; data=$(jq -cn --arg l "$login" --arg n "$name" --arg p "$p1" '{action:"owner", login:$l, name:$n, password:$p}')
  local out; out=$(invoke "$data")
  echo "$out" | jq -e '.ok == true' >/dev/null 2>&1 || show "$out"
  if echo "$out" | jq -e '.created == true' >/dev/null; then say "Создан владелец $(echo "$out" | jq -r .login)."; else say "Владельцу $(echo "$out" | jq -r .login) задан новый пароль, его входы на телефонах сброшены."; fi
}

cmd_migrate() {
  need_tools; yc_ok; folder
  local mode="" replace=false
  for a in "$@"; do
    case "$a" in --dry-run) mode=dry-run ;; --apply) mode=apply ;; --replace) replace=true ;; *) die "неизвестный параметр $a" ;; esac
  done
  [ -n "$mode" ] || die "укажите --dry-run (проверка без записи) или --apply (перенос)"
  if [ "$mode" = apply ] && [ "$replace" = true ]; then
    read -r -p "Данные версии 2 будут стёрты и перенесены из версии 1 заново. Напишите ДА: " yes
    [ "$yes" = "ДА" ] || die "отменено"
  fi
  say "Переношу… (обычно меньше минуты)"
  local out; out=$(invoke "$(jq -cn --arg m "$mode" --argjson r "$replace" '{action:"migrate", mode:$m, replace:$r}')")
  local f="$STATE/migrate-$mode-$(date +%Y%m%d-%H%M%S).json"
  echo "$out" > "$f"
  show "$out"
  say ""; say "Полный отчёт сохранён: $f"
  echo "$out" | jq -e '.ok == true' >/dev/null || die "есть расхождения — смотрите отчёт выше; данные версии 1 не изменены"
}

cmd_switch() {
  need_tools; yc_ok; folder
  local id; id=$(fn_id); local sa; sa=$(sa_id)
  [ -n "$id" ] || die "сначала ./kanavka.sh deploy"
  [ -n "$(gw_json "$GW_MAIN" | jq -r '.id // empty')" ] || die "нет рабочего шлюза $GW_MAIN"
  local users; users=$(invoke '{"action":"status"}' | jq -r '.users // 0')
  [ "$users" != "0" ] || die "в версии 2 нет ни одного сотрудника: сначала перенесите данные (migrate --apply) или создайте владельца (owner)"
  local cur; cur=$(yc serverless api-gateway get-spec --name "$GW_MAIN" --folder-id "$FOLDER_ID")
  if echo "$cur" | grep -q "$id"; then say "Рабочий адрес уже открывает версию 2."; return; fi
  echo "$cur" > "$STATE/gateway-$GW_MAIN-v1.yaml"
  local spec; spec=$(mktemp)
  sed -e "s/__FUNCTION_ID__/$id/g" -e "s/__SA_ID__/$sa/g" cloud/api-gateway.yaml > "$spec"
  yc serverless api-gateway update --name "$GW_MAIN" --folder-id "$FOLDER_ID" --spec "$spec" >/dev/null
  rm -f "$spec"
  local d; d=$(gw_json "$GW_MAIN" | jq -r .domain)
  say "Готово: рабочий шлюз $GW_MAIN (https://$d и ваш домен) открывает версию 2."
  say "Старая настройка сохранена в $STATE/gateway-$GW_MAIN-v1.yaml; вернуть: ./kanavka.sh rollback"
}

cmd_rollback() {
  need_tools; yc_ok; folder
  local f="$STATE/gateway-$GW_MAIN-v1.yaml"
  [ -f "$f" ] || die "нет сохранённой настройки версии 1 ($f): переключение делалось не этой папкой"
  yc serverless api-gateway update --name "$GW_MAIN" --folder-id "$FOLDER_ID" --spec "$f" >/dev/null
  say "Рабочий адрес снова открывает версию 1. Данные, введённые в версии 2, в версии 1 не видны."
}

cmd_backup()   { need_tools; yc_ok; folder; show "$(invoke '{"action":"backup"}')"; }
cmd_backups()  {
  need_tools; yc_ok; folder
  local out; out=$(invoke '{"action":"backups"}')
  echo "$out" | jq -e '.ok == true' >/dev/null 2>&1 || show "$out"
  echo "$out" | jq -r '.backups[] | "\(.key)   \(.size / 1024 | floor) КБ   \(.modified)"'
}
cmd_restore() {
  need_tools; yc_ok; folder
  local key="${1:-}"
  [ -n "$key" ] || die "укажите имя копии из списка ./kanavka.sh backups"
  read -r -p "Все текущие данные будут заменены копией $key (перед этим сделается ещё одна копия). Напишите ДА: " yes
  [ "$yes" = "ДА" ] || die "отменено"
  show "$(invoke "$(jq -cn --arg k "$key" '{action:"restore", key:$k, confirm:"ВОССТАНОВИТЬ"}')")"
  say "Восстановлено. Сотрудникам нужно войти заново."
}
cmd_wipe() {
  need_tools; yc_ok; folder
  local reset=false
  for a in "$@"; do case "$a" in --reset-codes) reset=true ;; *) die "неизвестный параметр $a" ;; esac; done
  say "Будут УДАЛЕНЫ все пластинки, журнал движений, чеки, ревизии и отчёты продаж."
  say "Останутся: сотрудники и их пароли, ящики и их названия, справочник Discogs."
  [ "$reset" = true ] && say "Номера кодов начнутся заново с KN000001 / SD000001." || say "Номера новых кодов продолжатся с прежних (старые наклейки не совпадут с новыми карточками)."
  say "Перед очисткой функция сама сделает резервную копию — из неё всё можно вернуть (./kanavka.sh restore …)."
  local yes; read -r -p "Чтобы стереть, напишите СТЕРЕТЬ: " yes
  [ "$yes" = "СТЕРЕТЬ" ] || die "отменено, ничего не удалено"
  show "$(invoke "$(jq -cn --argjson r "$reset" '{action:"wipe", confirm:"СТЕРЕТЬ", resetCodes:$r}')")"
  say "Телефоны сами заменят свой каталог на пустой при следующей синхронизации (в течение минуты)."
}
# Сертификат Минцифры (Russian Trusted Root CA) и выпускающий (Sub CA) для запросов функции к MAX (platform-api2.max.ru).
# Скачивается с Госуслуг; корневой сверяется по отпечатку SHA-256 (поэтому канал скачивания не важен),
# выпускающий — подписью корневого. Хранится в build/ и кладётся в архив функции как ru-ca.pem.
RU_ROOT_SHA256="D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31"
ru_ca() {
  local dest="$1" cache="build/ru-ca.pem" tmp
  command -v openssl >/dev/null 2>&1 || die "нужна программа openssl: sudo apt-get install -y openssl"
  mkdir -p build
  if [ ! -s "$cache" ]; then
    tmp=$(mktemp -d)
    for n in root sub; do
      curl -fsSL --max-time 30 -o "$tmp/$n.cer" "https://gu-st.ru/content/Other/doc/russian_trusted_${n}_ca.cer" \
        || curl -fsSL --max-time 30 -k -o "$tmp/$n.cer" "https://gu-st.ru/content/Other/doc/russian_trusted_${n}_ca.cer" \
        || { rm -rf "$tmp"; say "    ! не удалось скачать сертификат Минцифры — сообщения в MAX могут не отправляться. Повторите deploy позже."; return 0; }
      openssl x509 -inform DER -in "$tmp/$n.cer" -out "$tmp/$n.pem" 2>/dev/null || openssl x509 -in "$tmp/$n.cer" -out "$tmp/$n.pem" 2>/dev/null \
        || { rm -rf "$tmp"; die "скачанный сертификат Минцифры не читается"; }
    done
    local fp; fp=$(openssl x509 -in "$tmp/root.pem" -noout -fingerprint -sha256 | sed 's/^.*=//')
    [ "$fp" = "$RU_ROOT_SHA256" ] || { rm -rf "$tmp"; die "отпечаток сертификата Минцифры не совпал ($fp) — не используем его"; }
    openssl verify -CAfile "$tmp/root.pem" "$tmp/sub.pem" >/dev/null 2>&1 || { rm -rf "$tmp"; die "выпускающий сертификат Минцифры не подписан корневым — не используем его"; }
    cat "$tmp/root.pem" "$tmp/sub.pem" > "$cache"
    rm -rf "$tmp"
  fi
  cp "$cache" "$dest"
  ok "Russian Trusted Root CA (отпечаток сверен) — только для запросов к MAX"
}

# Ключ сервера для уведомлений на телефоны сотрудников (веб-пуш, VAPID): закрытый ключ P-256 в kanavka.env.
# Создаётся один раз. Если его сменить или удалить, уведомления на всех телефонах придётся включить заново.
vapid_key() {
  if [ -n "${VAPID_KEY:-}" ]; then ok "есть в kanavka.env"; return 0; fi
  command -v openssl >/dev/null 2>&1 || { say "    ! нет программы openssl — уведомления на телефон пока не работают"; return 0; }
  local k
  k=$(openssl ecparam -name prime256v1 -genkey -noout 2>/dev/null | openssl pkcs8 -topk8 -nocrypt -outform DER 2>/dev/null | base64 | tr '+/' '-_' | tr -d '=\n')
  if [ ${#k} -lt 150 ]; then say "    ! не удалось создать ключ — уведомления на телефон пока не работают"; return 0; fi
  { printf '\n# Ключ уведомлений на телефоны сотрудников. Создан ./kanavka.sh deploy — не меняйте и никому не отправляйте.\n'; printf 'VAPID_KEY=%s\n' "$k"; } >> kanavka.env
  chmod 600 kanavka.env
  VAPID_KEY=$k
  ok "создан и сохранён в kanavka.env (не удаляйте его: иначе уведомления придётся включать на телефонах заново)"
}

# Привязать себя к боту MAX: заказы будут приходить вам в личные сообщения.
cmd_max() {
  need_tools; yc_ok; folder
  [ -n "${MAX_BOT_TOKEN:-}" ] || die "в kanavka.env нет MAX_BOT_TOKEN — впишите токен бота и выполните ./kanavka.sh deploy"
  local out code link i
  out=$(invoke '{"action":"max-link"}')
  echo "$out" | jq -e '.ok == true' >/dev/null 2>&1 || show "$out"
  code=$(echo "$out" | jq -r '.code'); link=$(echo "$out" | jq -r '.link // empty')
  say ""
  say "На телефоне, в MAX под своим номером:"
  [ -n "$link" ] && say "  1) откройте ссылку  $link  и нажмите «Начать»" || say "  1) найдите бота «$(echo "$out" | jq -r '.bot')» и нажмите «Начать»"
  say "  2) если бот уже открыт — просто отправьте ему код  $code"
  say "Жду до 3 минут…"
  for i in $(seq 1 8); do
    out=$(invoke "{\"action\":\"max-link\",\"code\":\"$code\"}")
    echo "$out" | jq -e '.ok == true' >/dev/null 2>&1 || show "$out"
    if echo "$out" | jq -e '.linked == true' >/dev/null 2>&1; then
      ok "готово: заказы будут приходить пользователю MAX «$(echo "$out" | jq -r '.name')»"
      echo "$out" | jq -e '.sent == true' >/dev/null 2>&1 || say "    ! проверочное сообщение не ушло — посмотрите ./kanavka.sh logs"
      echo "$out" | jq -e '.chatOverride == true' >/dev/null 2>&1 && say "    ! в kanavka.env задан MAX_CHAT_ID — пока он есть, заказы идут туда. Уберите его и повторите deploy."
      return 0
    fi
  done
  die "не дождался «Начать» с кодом $code. Повторите ./kanavka.sh max"
}

# популярность Discogs для витрины: порциями, пока не обновятся все пластинки в наличии (Discogs — 60 запросов в минуту)
cmd_popularity() {
  need_tools; yc_ok; folder
  local out rem prev=-1
  while :; do
    out=$(invoke '{"action":"popularity","limit":200}')
    show "$out"
    rem=$(echo "$out" | jq -r '.remaining // 0')
    [ "$rem" = "0" ] && break
    [ "$rem" = "$prev" ] && { say "Discogs пока не отвечает — повторите позже: ./kanavka.sh popularity"; break; }
    prev=$rem; sleep 30
  done
}
cmd_check_data() { need_tools; yc_ok; folder; show "$(invoke '{"action":"check"}')"; }
cmd_status() {
  need_tools; yc_ok; folder
  show "$(invoke '{"action":"status"}')"
  local d; d=$(gw_json "$GW_MAIN" | jq -r '.domain // empty'); [ -n "$d" ] && say "Рабочий шлюз: https://$d"
  d=$(gw_json "$GW_TEST" | jq -r '.domain // empty'); [ -n "$d" ] && say "Проверочный адрес: https://$d"
  d=$(gw_json "$GW_SHOP" | jq -r '.domain // empty'); [ -n "$d" ] && say "Витрина: https://$d"
}
cmd_logs() { need_tools; yc_ok; folder; yc serverless function logs --name "$FN" --folder-id "$FOLDER_ID" --since "${1:-1h}" --limit 200; }

case "${1:-}" in
  ""|help|-h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
load_env
case "${1:-}" in
  check) cmd_check ;;
  deploy) cmd_deploy ;;
  owner) shift; cmd_owner "$@" ;;
  migrate) shift; cmd_migrate "$@" ;;
  switch) cmd_switch ;;
  rollback) cmd_rollback ;;
  backup) cmd_backup ;;
  backups) cmd_backups ;;
  restore) shift; cmd_restore "$@" ;;
  check-data) cmd_check_data ;;
  wipe) shift; cmd_wipe "$@" ;;
  status) cmd_status ;;
  popularity) cmd_popularity ;;
  max) cmd_max ;;
  logs) shift; cmd_logs "$@" ;;
  *) die "неизвестная команда «$1». Список команд: ./kanavka.sh help" ;;
esac
