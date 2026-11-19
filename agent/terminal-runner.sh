#!/usr/bin/env bash
# Runs inside the "Agent Terminal" tmux pane on the virtual desktop.
#
# The pi extension (agent/terminal.ts) submits jobs by writing files into
# $JOBDIR and their id into the $JOBDIR/queue FIFO. Each job is printed and
# executed here, so the user watches the agent's commands and output live,
# while the extension streams the same output back to the model.
#
#   <id>.cmd   script to execute with bash           -> <id>.out, <id>.exit
#   <id>.show  the command as displayed (without injected environment)
#   <id>.cwd   working directory
#   <id>.note  text to print instead of running anything
#   <id>.sandbox  bwrap arguments (NUL-separated): run the command in that sandbox
#   <id>.watch    folders (one per line) to look in for files the command changed -> <id>.changed

jobdir="$1"
title="${2:-Agent Terminal}"   # one Agent Terminal per agent, e.g. "Agent Terminal · 研究员"
fifo="$jobdir/queue"

# Survive Ctrl+C (used to interrupt jobs); a handler, not "ignore", so the
# job itself still receives SIGINT.
trap 'true' INT

printf '\033]0;%s\007' "$title"
printf '\033[2m%s\033[0m\n' "anywhere - $title: commands run by the agent appear here."

# Keep the queue open (read-write, so it never hits EOF) for the runner's whole
# life. Reopening it for every read would drop an id written while the previous
# read was closing: a FIFO discards its buffer once no end is open.
exec 3<>"$fifo"

# Every file in the watched folders ("${watch[@]}"), sorted, skipping heavy
# folders: compared before and after a command to notice deleted files.
list_files() {
  timeout 5 find "${watch[@]}" \( -name .git -o -name node_modules -o -name .venv -o -name __pycache__ -o -name .cache \) -prune \
    -o -type f -print 2>/dev/null | head -n 50000 | LC_ALL=C sort
}

while true; do
  if ! read -r id <&3; then
    sleep 0.1
    continue
  fi
  [ -n "$id" ] || continue

  if [ -f "$jobdir/$id.note" ]; then
    printf '\n%s\n' "$(cat "$jobdir/$id.note")"
    rm -f "$jobdir/$id.note"
    continue
  fi
  [ -f "$jobdir/$id.cmd" ] || continue

  cwd=$(cat "$jobdir/$id.cwd" 2>/dev/null || echo "$HOME")
  shown_cwd=${cwd/#$HOME/\~}
  shown_cmd=$(cat "$jobdir/$id.show" 2>/dev/null || cat "$jobdir/$id.cmd")
  printf '\n\033[1;36m%s\033[0m \033[1;32m$\033[0m %s\n' "$shown_cwd" "$shown_cmd"

  if [ -f "$jobdir/$id.watch" ]; then
    mapfile -t watch < "$jobdir/$id.watch"
    touch "$jobdir/$id.mark"
    list_files > "$jobdir/$id.before"
  fi
  # 3<&-: jobs (and anything they leave running) must not hold the queue open.
  if [ -f "$jobdir/$id.sandbox" ]; then
    # Only the command runs in the sandbox; this runner stays outside to show and record output.
    mapfile -d '' -t sandbox < "$jobdir/$id.sandbox"
    (cd "$cwd" 2>/dev/null || cd "$HOME"; exec bwrap "${sandbox[@]}" bash "$jobdir/$id.cmd") </dev/null 3<&- 2>&1 | tee "$jobdir/$id.out" 3<&-
  else
    (cd "$cwd" 2>/dev/null || cd "$HOME"; exec bash "$jobdir/$id.cmd") </dev/null 3<&- 2>&1 | tee "$jobdir/$id.out" 3<&-
  fi
  code=${PIPESTATUS[0]}
  [ "$code" -eq 0 ] || printf '\033[31m[exit %s]\033[0m\n' "$code"

  # The files the command changed or deleted in the watched folders: at most 200, within a few seconds.
  if [ -f "$jobdir/$id.watch" ]; then
    {
      timeout 5 find "${watch[@]}" \( -name .git -o -name node_modules -o -name .venv -o -name __pycache__ -o -name .cache \) -prune \
        -o -type f -newer "$jobdir/$id.mark" -print 2>/dev/null
      list_files | LC_ALL=C comm -23 "$jobdir/$id.before" -
    } | head -n 200 > "$jobdir/$id.changed.tmp"
    mv "$jobdir/$id.changed.tmp" "$jobdir/$id.changed"
    rm -f -- "${jobdir:?}/${id:?}.mark" "${jobdir:?}/${id:?}.before"
  fi

  echo "$code" > "$jobdir/$id.exit.tmp" && mv "$jobdir/$id.exit.tmp" "$jobdir/$id.exit"
done
