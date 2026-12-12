import { Menu, Tray, nativeImage } from "electron";
import path from "node:path";

interface TrayOptions { onOpen: () => void; onQuit: () => void; onToggle: (bounds: Electron.Rectangle) => void }

export function createTray({ onOpen, onQuit, onToggle }: TrayOptions) {
  const file = process.platform === "darwin" ? "trayTemplate.png" : "tray.png";
  const image = nativeImage.createFromPath(path.join(__dirname, file));
  if (process.platform === "darwin") image.setTemplateImage(true);
  const tray = new Tray(image);
  tray.setToolTip("PulseOps");

  function buildMenu(point: SamplePoint | undefined): Menu {
    const stat = (label: string, value: number | undefined): Electron.MenuItemConstructorOptions => ({ label: `${label}: ${value === undefined ? "—" : value.toFixed(0) + "%"}`, enabled: false });
    return Menu.buildFromTemplate([
      { label: "Open PulseOps", click: onOpen },
      { type: "separator" },
      stat("CPU", point?.cpu), stat("Memory", point?.memory), stat("Disk", point?.disk),
      { type: "separator" },
      { label: "Quit PulseOps", click: onQuit }
    ]);
  }

  let latest: SamplePoint | undefined;
  tray.on("click", (_event, bounds) => onToggle(bounds));
  tray.on("right-click", () => tray.popUpContextMenu(buildMenu(latest)));

  return {
    update(point: SamplePoint): void {
      const summary = `CPU ${point.cpu.toFixed(0)}%  Memory ${point.memory.toFixed(0)}%`;
      tray.setToolTip(`PulseOps\n${summary}`);
      if (process.platform === "darwin") tray.setTitle(`${point.cpu.toFixed(0)}%`);
      latest = point;
    },
    destroy(): void { tray.destroy(); }
  };
}
