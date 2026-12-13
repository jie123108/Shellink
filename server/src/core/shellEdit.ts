import { echoProofEcho, shellQuote } from './FileTransfer.js'

export function commitEdit(path: string, tmp: string, marker: string): string {
  const dest = shellQuote(path.startsWith('/') ? path : './' + path)
  return `[ -f ${dest} ] && [ ! -L ${dest} ] && mv -f ${shellQuote(tmp)} ${dest} && ${echoProofEcho(marker)} || printf '\\nSP_MOVE_FAILED\\n'`
}

// The legacy "sed" engine runs on hosts without Python. Use POSIX shell
// literal matching so neither side of an edit becomes a regular expression.
export function shellEditScript(path: string, oldText: string, newText: string, tmp: string): string {
  const src = path.startsWith('/') ? path : './' + path
  return `
export LC_ALL=C
src=${shellQuote(src)}
tmp=${shellQuote(tmp)}
old=${shellQuote(oldText)}
new=${shellQuote(newText)}
exec 3>&1
fail() { printf '\\nSP_EDIT:err:%s:%s\\n' "$1" "$2" >&3; exit 1; }
io() { fail io 'Could not safely replace file'; }
[ -f "$src" ] || fail missing 'file not found'
[ -r "$src" ] && [ -w "$src" ] && [ ! -L "$src" ] || io
[ "$old" != "$new" ] || fail no_change 'No changes made'
size=$(wc -c < "$src") || io
(umask 077; set -C; : > "$tmp") || io
trap 'rm -f "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cp -p "$src" "$tmp" || io
found=0
while :; do
  line=
  if IFS= read -r line; then nl=1; else nl=0; [ -n "$line" ] || break; fi
  case "$line" in
    *"$old"*)
      [ "$found" = 0 ] || fail duplicate 'oldText must be unique'
      prefix=\${line%%"$old"*}
      rest=\${line#"$prefix"?}
      case "$rest" in *"$old"*) fail duplicate 'oldText must be unique';; esac
      line="$prefix$new\${line#*"$old"}"
      found=1
      ;;
  esac
  printf '%s' "$line" || io
  if [ "$nl" = 1 ]; then printf '\\n' || io; fi
done < "$src" > "$tmp" || io
[ "$found" = 1 ] || fail not_found 'Could not find the exact text'
bytes=$(wc -c < "$tmp") || io
[ "$bytes" -eq "$((size - \${#old} + \${#new}))" ] || io
trap - EXIT
printf '\\nSP_EDIT:ok:1\\n'
`
}
