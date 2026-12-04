# docs/demo/demo.gif. Regenerate with `pnpm demo` (needs vhs, ttyd, and ffmpeg).
# The hidden part builds and exposes dist/cli.js as `gauntlet`. The recording
# is `gauntlet run --adapter reference-naive --category json`.

Output docs/demo/demo.gif

Require node
Require pnpm
Require ttyd
Require ffmpeg

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 16
Set LineHeight 1.2
Set Columns 108
Set Rows 20
Set Padding 16
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms
Set Framerate 12
Set CursorBlink false
Set WindowBar Colorful
Set WindowBarSize 32

Hide
Type `pnpm build && chmod +x dist/cli.js && hash -p "$PWD/dist/cli.js" gauntlet && export PS1='$ ' && echo GAUNTLET_DEMO_READY`
Enter
Wait+Screen@120s /GAUNTLET_DEMO_READY/
Type "clear"
Enter
Sleep 1s
Show

Sleep 400ms
Type "gauntlet run --adapter reference-naive --category json"
Sleep 700ms
Enter
Wait+Screen@30s /robustness:/
Sleep 5.5s
