#!/bin/sh
# Arguments:
#   $1 - current unread count (also available as PAAB_UNREAD_COUNT)
#   $2 - previous polled unread count, or 0 initially / after unread drops to 0 (also available as PAAB_PREV_UNREAD_COUNT)
set -eu

unread=${1:-${PAAB_UNREAD_COUNT:-0}}
prev=${2:-${PAAB_PREV_UNREAD_COUNT:-0}}

printf '[paab] new unread messages: %s (previous: %s)\n' "$unread" "$prev"
