---
description: Toggle smart-guard on/off (writes ~/.config/opencode/smart-guard.state)
agent: build
---
!`STATE="${HOME}/.config/opencode/smart-guard.state"
if [ -f "$STATE" ] && [ "$(cat "$STATE" 2>/dev/null)" = "off" ]; then
  printf "on" > "$STATE"
  echo "Smart guard: ON (LLM-evaluated bash)"
else
  printf "off" > "$STATE"
  echo "Smart guard: OFF (bash unmoderated — be careful!)"
fi`
