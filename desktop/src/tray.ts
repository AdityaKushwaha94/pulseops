import { Menu, Tray, nativeImage } from "electron";
import path from "node:path";

interface TrayOptions { onOpen: () => void; onQuit: () => void }

export function createTray({ onOpen, onQuit }: TrayOptions) {
  const file = process.platform === "darwin" ? "trayTemplate.png" : "tray.png";
  const image = nativeImage.createFromPath(path.join(__dirname, file));
  if (process.platform === "darwin") image.setTemplateImage(true);
  const tray = new Tray(image);
  tray.setToolTip("PulseOps");
  let updates = 0;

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

  tray.on("click", onOpen);
  tray.setContextMenu(buildMenu(undefined));

  return {
    update(point: SamplePoint): void {
      const summary = `CPU ${point.cpu.toFixed(0)}%  Memory ${point.memory.toFixed(0)}%`;
      tray.setToolTip(`PulseOps\n${summary}`);
      if (process.platform === "darwin") tray.setTitle(`${point.cpu.toFixed(0)}%`);
      updates += 1;
      if (updates % 5 === 1) tray.setContextMenu(buildMenu(point));
    },
    destroy(): void { tray.destroy(); }
  };
}
