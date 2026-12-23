#!/bin/sh
# Start Claude Code connected to the desk on the main machine. The hooks apply to this session only;
# ~/.claude/settings.json is not touched. usage: desk-claude [--in folder] [claude options]
if [ "${1:-}" = --in ]; then
  cd "$2" || exit 1
  shift 2
fi
export DESK_NO_REGISTER=1 # the old address book's start-up note; this session uses the desk itself
exec claude --settings "$HOME/.local/share/desk-remote/claude.json" "$@"
