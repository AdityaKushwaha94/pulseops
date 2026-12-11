const form = document.querySelector("#connect-form");
const address = document.querySelector("#server-url");
const button = document.querySelector("#connect-button");
const errorBox = document.querySelector("#connection-error");

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

window.pulseOpsDesktop.getConnection().then(({ url, message }) => {
  if (url) address.value = url;
  if (message) showError(message);
}).catch(() => showError("Connection settings could not be loaded. Restart PulseOps and try again."));

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  button.disabled = true;
  button.textContent = "Connecting…";

  try {
    await window.pulseOpsDesktop.connect(address.value);
  } catch (error) {
    showError(error instanceof Error ? error.message : "Could not save this server address.");
    button.disabled = false;
    button.innerHTML = 'Connect to PulseOps <span aria-hidden="true">→</span>';
    address.focus();
  }
});

document.querySelector("#local-button").addEventListener("click", async () => {
  errorBox.hidden = true;
  try {
    await window.pulseOpsDesktop.startLocal();
  } catch (error) {
    showError(error instanceof Error ? error.message : "Could not start local monitoring.");
  }
});
