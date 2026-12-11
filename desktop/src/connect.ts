(() => {
  const find = <T extends HTMLElement>(selector: string): T => {
    const node = document.querySelector<T>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  const form = find<HTMLFormElement>("#connect-form");
  const address = find<HTMLInputElement>("#server-url");
  const button = find<HTMLButtonElement>("#connect-button");
  const errorBox = find<HTMLElement>("#connection-error");
  const api = window.pulseOpsDesktop;

  function showError(message: string): void {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  api.getConnection().then(({ url, message }) => {
    if (url) address.value = url;
    if (message) showError(message);
  }).catch(() => showError("Connection settings could not be loaded. Restart PulseOps and try again."));

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    button.disabled = true;
    button.textContent = "Connecting…";
    try {
      await api.connect(address.value);
    } catch (error) {
      showError(error instanceof Error ? error.message : "Could not save this server address.");
      button.disabled = false;
      button.innerHTML = 'Connect to PulseOps <span aria-hidden="true">→</span>';
      address.focus();
    }
  });

  find<HTMLButtonElement>("#local-button").addEventListener("click", async () => {
    errorBox.hidden = true;
    try {
      await api.startLocal();
    } catch (error) {
      showError(error instanceof Error ? error.message : "Could not start local monitoring.");
    }
  });
})();
