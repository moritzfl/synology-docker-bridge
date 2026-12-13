#!/bin/sh
cd "$(dirname "$0")" || exit 1
. ./auth.sh
require_access
[ "${REQUEST_METHOD:-GET}" = POST ] || json_error 405 method

VAR="${SYNOPKG_PKGVAR:-/var/packages/{{id}}/var}"
TOKEN="$(cat "$VAR/token" 2>/dev/null || true)"
[ -n "$TOKEN" ] || json_error 500 bridge-token

groups='[]'
if [ "{{identityHeaders}}" = true ]; then
  groups=$(json_groups) || json_error 403 denied
fi
out="$(bridge_curl "$TOKEN" -sS --max-time 20 -X POST \
  -H 'Content-Type: application/json' \
  --data-binary "{\"user\":\"$(json_string "$user")\",\"groups\":$groups,\"name\":\"$(json_string "$(full_name)")\",\"origin\":\"$(json_string "$HTTP_ORIGIN")\"}" \
  "http://localhost/session" 2>/dev/null)" || json_error 502 bridge
# Only a selector is visible to the wrapper. The browser supplies the other half, including
# across same-host ports. A unique cookie per exchange allows concurrent tabs.
case "$out" in *[!0-9a-f]*|'') json_error 502 bridge ;; esac
[ "${#out}" = 64 ] || json_error 502 bridge
selector=$(printf '%.16s' "$out")
secure=""
case "$HTTP_ORIGIN" in https:*) secure="; Secure" ;; esac
printf 'Status: 200\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n'
printf 'Set-Cookie: {{sessionCookie}}_grant_%s=%s; Path={{cookiePath}}; HttpOnly; SameSite=Strict; Max-Age={{oneTimeSeconds}}%s\r\n\r\n' "$selector" "${out#"$selector"}" "$secure"
printf '{"selector":"%s"}\n' "$selector"
