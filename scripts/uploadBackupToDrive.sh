#!/usr/bin/env bash
# Upload sécurisé d'une sauvegarde vers Google Drive (Audit 11-E — correction 11-D-01).
# - Contrôle transport curl + statut HTTP 2xx exclusif
# - Validation stricte jq -e de l'id Drive et du nom de fichier
# - Écriture GITHUB_ENV uniquement après validation (une ligne, alphabet sûr)
# - Aucun dump de réponse / token / secret dans les logs
#
# Variables requises :
#   BACKUP_FILE, GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET,
#   GDRIVE_REFRESH_TOKEN, GDRIVE_FOLDER_ID
# Optionnelles :
#   GITHUB_ENV (si défini, exporte CURRENT_BACKUP_ID et BACKUP_FILE validés)
#   UPLOAD_CURL_BIN (défaut: curl) — injectable pour les tests

set -euo pipefail

BACKUP_NAME_RE='^backup_expiry_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}\.sql\.gz$'
DRIVE_ID_RE='^[A-Za-z0-9_-]+$'
FOLDER_ID_RE='^[A-Za-z0-9_-]+$'

CURL_BIN="${UPLOAD_CURL_BIN:-curl}"

log_err() {
  printf '%s\n' "$1" >&2
}

# Écrit KEY=VALUE dans GITHUB_ENV uniquement si VALUE est une seule ligne sûre.
# Refuse tout caractère de contrôle / retour à la ligne / '=' ambigu côté clé.
append_github_env() {
  local key="$1"
  local value="$2"

  if [[ ! "$key" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    log_err "GITHUB_ENV: clé invalide"
    return 1
  fi

  if [[ -z "$value" ]]; then
    log_err "GITHUB_ENV: valeur vide"
    return 1
  fi

  # Une seule ligne, aucun contrôle ASCII (y compris CR/LF/TAB/NUL via $'')
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]; then
    log_err "GITHUB_ENV: valeur multiligne ou contrôle interdite"
    return 1
  fi

  # Défense supplémentaire : aucun octet de contrôle C0
  case "$value" in
    *[[:cntrl:]]*)
      log_err "GITHUB_ENV: caractère de contrôle interdit"
      return 1
      ;;
  esac

  if [[ -z "${GITHUB_ENV:-}" ]]; then
    return 0
  fi

  printf '%s=%s\n' "$key" "$value" >> "$GITHUB_ENV"
}

assert_backup_filename() {
  local name="$1"
  if [[ ! "$name" =~ $BACKUP_NAME_RE ]]; then
    log_err "nom de sauvegarde invalide"
    return 1
  fi
  if [[ "$name" == *$'\n'* || "$name" == *$'\r'* ]]; then
    log_err "nom de sauvegarde multiligne interdit"
    return 1
  fi
}

assert_folder_id() {
  local id="$1"
  if [[ ! "$id" =~ $FOLDER_ID_RE ]]; then
    log_err "GDRIVE_FOLDER_ID invalide"
    return 1
  fi
}

# Extrait et valide .id : string JSON, non vide, [A-Za-z0-9_-]+, une ligne.
# Utilise jq -e (échec fermé si type/format incorrect).
extract_drive_file_id() {
  local json="$1"
  local file_id

  if [[ -z "$json" ]]; then
    log_err "réponse upload vide"
    return 1
  fi

  # jq stderr silencieux : ne jamais fuiter le corps de réponse
  if ! file_id=$(printf '%s' "$json" | jq -e -r '
    if type != "object" then
      error("response not object")
    elif (.id | type) != "string" then
      error("id must be string")
    elif (.id | length) < 1 then
      error("id empty")
    elif (.id | test("^[A-Za-z0-9_-]+$") | not) then
      error("id charset invalid")
    else
      .id
    end
  ' 2>/dev/null); then
    log_err "identifiant Drive invalide ou absent"
    return 1
  fi

  if [[ -z "$file_id" || "$file_id" == "null" ]]; then
    log_err "identifiant Drive invalide ou absent"
    return 1
  fi

  if [[ ! "$file_id" =~ $DRIVE_ID_RE ]]; then
    log_err "identifiant Drive charset invalide"
    return 1
  fi

  if [[ "$file_id" == *$'\n'* || "$file_id" == *$'\r'* ]]; then
    log_err "identifiant Drive multiligne interdit"
    return 1
  fi

  printf '%s' "$file_id"
}

# Extrait access_token : string non vide, sans contrôle / newline. Ne journalise jamais le token.
extract_access_token() {
  local json="$1"
  local token

  if [[ -z "$json" ]]; then
    log_err "réponse OAuth vide"
    return 1
  fi

  # jq stderr silencieux : ne jamais fuiter le JSON OAuth
  if ! token=$(printf '%s' "$json" | jq -e -r '
    if type != "object" then
      error("response not object")
    elif (.access_token | type) != "string" then
      error("access_token must be string")
    elif (.access_token | length) < 1 then
      error("access_token empty")
    elif (.access_token | test("[\n\r\t]")) then
      error("access_token control chars")
    else
      .access_token
    end
  ' 2>/dev/null); then
    log_err "échec d'obtention du jeton OAuth"
    return 1
  fi

  if [[ -z "$token" || "$token" == "null" ]]; then
    log_err "échec d'obtention du jeton OAuth"
    return 1
  fi

  if [[ "$token" == *$'\n'* || "$token" == *$'\r'* ]]; then
    log_err "échec d'obtention du jeton OAuth"
    return 1
  fi

  printf '%s' "$token"
}

# curl avec corps dans un fichier temporaire + code HTTP via -w.
# Échec si : erreur transport (code retour curl ≠ 0) OU statut hors 2xx.
# Ne dump jamais le corps en cas d'échec.
http_request() {
  local method="$1"
  local url="$2"
  shift 2

  local body_file http_code curl_rc
  body_file="$(mktemp)"
  http_code=""
  curl_rc=0

  # shellcheck disable=SC2086
  set +e
  http_code="$("$CURL_BIN" -sS -X "$method" -o "$body_file" -w "%{http_code}" "$@" "$url")"
  curl_rc=$?
  set -e

  if [[ "$curl_rc" -ne 0 ]]; then
    rm -f "$body_file"
    log_err "erreur de transport HTTP"
    return 1
  fi

  if [[ ! "$http_code" =~ ^[0-9]{3}$ ]]; then
    rm -f "$body_file"
    log_err "code HTTP illisible"
    return 1
  fi

  # 2xx uniquement — les 3xx (redirections) sont rejetés
  if [[ ! "$http_code" =~ ^2[0-9][0-9]$ ]]; then
    rm -f "$body_file"
    log_err "HTTP ${http_code} rejeté"
    return 1
  fi

  cat "$body_file"
  local cat_rc=$?
  rm -f "$body_file"
  return "$cat_rc"
}

fetch_oauth_token() {
  local response token

  response="$(http_request POST "https://oauth2.googleapis.com/token" \
    --data-urlencode "client_id=${GDRIVE_CLIENT_ID}" \
    --data-urlencode "client_secret=${GDRIVE_CLIENT_SECRET}" \
    --data-urlencode "refresh_token=${GDRIVE_REFRESH_TOKEN}" \
    --data-urlencode "grant_type=refresh_token")" || return 1

  token="$(extract_access_token "$response")" || return 1
  printf '%s' "$token"
}

upload_multipart() {
  local access_token="$1"
  local backup_file="$2"
  local folder_id="$3"
  local boundary response
  local multipart_file metadata

  boundary="backup_boundary_$$"
  metadata="$(printf '{"name":"%s","parents":["%s"]}' "$backup_file" "$folder_id")"
  multipart_file="$(mktemp)"

  {
    printf -- '--%s\r\n' "$boundary"
    printf 'Content-Type: application/json; charset=UTF-8\r\n\r\n'
    printf '%s\r\n' "$metadata"
    printf -- '--%s\r\n' "$boundary"
    printf 'Content-Type: application/gzip\r\n\r\n'
    cat "$backup_file"
    printf '\r\n--%s--\r\n' "$boundary"
  } > "$multipart_file"

  set +e
  response="$(http_request POST \
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart" \
    -H "Authorization: Bearer ${access_token}" \
    -H "Content-Type: multipart/related; boundary=${boundary}" \
    --data-binary @"$multipart_file")"
  local upload_rc=$?
  set -e

  rm -f "$multipart_file"

  if [[ "$upload_rc" -ne 0 ]]; then
    log_err "échec de l'upload Google Drive"
    return 1
  fi

  printf '%s' "$response"
}

main() {
  if [[ -z "${BACKUP_FILE:-}" ]]; then
    log_err "BACKUP_FILE manquant"
    exit 1
  fi

  assert_backup_filename "$BACKUP_FILE" || exit 1

  if [[ ! -f "$BACKUP_FILE" ]]; then
    log_err "fichier de sauvegarde introuvable"
    exit 1
  fi

  if [[ -z "${GDRIVE_CLIENT_ID:-}" || -z "${GDRIVE_CLIENT_SECRET:-}" || -z "${GDRIVE_REFRESH_TOKEN:-}" ]]; then
    log_err "identifiants OAuth Google Drive manquants"
    exit 1
  fi

  if [[ -z "${GDRIVE_FOLDER_ID:-}" ]]; then
    log_err "GDRIVE_FOLDER_ID manquant"
    exit 1
  fi

  assert_folder_id "$GDRIVE_FOLDER_ID" || exit 1

  local access_token response file_id

  access_token="$(fetch_oauth_token)" || exit 1
  response="$(upload_multipart "$access_token" "$BACKUP_FILE" "$GDRIVE_FOLDER_ID")" || exit 1
  # Ne jamais conserver/afficher le token ensuite
  unset access_token

  file_id="$(extract_drive_file_id "$response")" || exit 1

  # Export GITHUB_ENV uniquement après validations strictes
  append_github_env "BACKUP_FILE" "$BACKUP_FILE" || exit 1
  append_github_env "CURRENT_BACKUP_ID" "$file_id" || exit 1

  printf 'Uploaded backup to Google Drive with file ID: %s\n' "$file_id"
}

# Exécution CLI (sauf si sourcé pour tests via UPLOAD_BACKUP_SOURCED=1)
if [[ "${UPLOAD_BACKUP_SOURCED:-0}" != "1" ]]; then
  main "$@"
fi
