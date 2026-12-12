(() => {
const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector(selector) as T;
const rate = (value: number): string => (value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB/s` : `${Math.round(value / 1024)} KB/s`);
const level = (value: number): string => (value >= 90 ? "high" : value >= 75 ? "warm" : "ok");

function setBar(id: string, value: number): void {
  const row = $(`#${id}`);
  row.querySelector("b")!.textContent = `${value.toFixed(0)}%`;
  const fill = row.querySelector<HTMLElement>("i")!;
  fill.style.width = `${Math.min(100, Math.max(0, value))}%`;
  fill.className = level(value);
}

function fillList(id: string, rows: { name: string; text: string }[]): void {
  $(id).replaceChildren(...rows.map((r) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = r.name;
    const value = document.createElement("b");
    value.textContent = r.text;
    li.append(name, value);
    return li;
  }));
}

window.pulseOpsMini.onData((d) => {
  setBar("m-cpu", d.cpu); setBar("m-mem", d.memory); setBar("m-disk", d.disk);
  $("#m-down").textContent = rate(d.netIn);
  $("#m-up").textContent = rate(d.netOut);
  const battery = $("#m-battery");
  battery.hidden = !d.battery;
  if (d.battery) battery.textContent = `Battery ${d.battery.percent}%, ${d.battery.state}`;
  fillList("#m-top-cpu", d.apps.byCpu.map((a) => ({ name: a.name, text: `${a.cpu.toFixed(0)}%` })));
  fillList("#m-top-mem", d.apps.byMemory.map((a) => ({ name: a.name, text: `${(a.memKb / 1048576).toFixed(1)} GB` })));
});
$("#m-open").addEventListener("click", () => window.pulseOpsMini.open());
$("#m-quit").addEventListener("click", () => window.pulseOpsMini.quit());
})();
