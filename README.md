<div align="center">

<img src="assets/logo.svg" alt="Todoist for GNOME logo" width="96" height="96">

# Todoist for GNOME
! Not officially supported by Todoist !

**Your Todoist tasks, right in the top panel.**

[![GNOME Shell](https://img.shields.io/badge/GNOME%20Shell-45%E2%80%9351-4A86CF?logo=gnome&logoColor=white)](https://extensions.gnome.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Get it on GNOME Extensions](https://img.shields.io/badge/GNOME%20Extensions-Install-e44332)](https://extensions.gnome.org/extension/11070/todoist-for-gnome/)

</div>

---

## Introduction

**Todoist for GNOME** adds a Todoist dropdown to your top panel, so you can check and manage your tasks without opening a browser tab or the desktop app. Also, bind a shortcut, and add tasks even more faster with Todoist style popup window

Click a task in the panel menu to copy its full title to the clipboard.

<div align="center">

| Panel dropdown | Add task popup |
|:---:|:---:|
| <img src="assets/panel.jpg" alt="Panel dropdown showing the task list" width="380"> | <img src="assets/modal-dialog.png" alt="Add task popup dialog" width="380"> |

</div>

## Installation

### GNOME Extensions Website

<a href="https://extensions.gnome.org/extension/11070/todoist-for-gnome/">
  <!-- Button SVG by Just Perfection developer -->
  <img src="./assets/download-from-ego.svg" height="80">
</a>

### Manual Installation

If the latest version of the extension is not yet available on the GNOME Extensions
website, you can install it manually.

1. Clone, package, and install the extension.
   ```bash
   git clone https://github.com/cheapdramas/todoist-for-gnome
   cd todoist-for-gnome
   gnome-extensions pack . --extra-source=images/
   gnome-extensions install "todoist-for-gnome@cheapdramas.github.io.shell-extension.zip" --force
   ```
   `gnome-extensions pack` creates the ZIP in the repository directory.

2. Log out and log back in to reload GNOME Shell.

3. Enable the extension.
   ```bash
   gnome-extensions enable todoist-for-gnome@cheapdramas.github.io
   ```

   You can also enable "Todoist for GNOME" in the Extensions app.

## Setup / Settings

### 1. Get your Todoist API token

1. Open Todoist and go to **Settings → Integrations → Developer**.
2. Copy the **API token** shown there.

### 2. Add it to the extension

1. Open **GNOME Extensions** (or run `gnome-extensions prefs todoist-for-gnome@cheapdramas.github.io`).
2. Find **Todoist for GNOME** and open its settings.
3. Paste the token into the **API Token** field.

### 3. (Optional) Pick your Todoist app

In the same settings window, click **Choose...** next to **Todoist Application** and select the Todoist `.desktop` file (native, Flatpak or Snap). The **Open Todoist** menu item launches this application.

### 4. (Optional) Set a keyboard shortcut

Still in settings, click **Change...** next to **Add Task** and press the key combination you want to use to open the quick "Add task" popup from anywhere.

## Contributing

Issues and pull requests are welcome. If you run into a bug or have an idea for a feature, please open an issue.

## License

[MIT](LICENSE)
