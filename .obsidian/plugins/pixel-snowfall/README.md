# Pixel Snowfall

Pixel-art snow over your Obsidian window, with a bit of physics.

- Flakes in three pixel sizes; bigger ones fall faster (depth feel)
- Gusting wind and per-flake sway
- Snow piles up on the bottom of the window (on top of the status bar) and slides into drifts like sand
- The cursor pushes flakes away and shovels through the piles
- The text caret is a solid object, and its movement trail (the bar Ninja Cursor draws between the old and new caret position) sweeps flakes along
- Note headings and the note title are ledges: snow lands and piles on them
- Light/dark theme aware palette
- Commands: Toggle snowfall, Clear snow piles, Blizzard

## Install (manual)

1. Copy the `pixel-snowfall` folder (with `main.js`, `manifest.json`, `styles.css`) to
   `<your vault>/.obsidian/plugins/`
2. In Obsidian: Settings → Community plugins → reload → enable **Pixel Snowfall**.
3. Tweak it in the plugin's settings tab, or click the snowflake in the ribbon to toggle.
