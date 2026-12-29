import { App } from "@modelcontextprotocol/ext-apps";

declare global {
  interface Window {
    app: App;
    events: unknown[];
  }
}

const app = new App(
  { name: "Browser fixture", version: "1.0.0" },
  { availableDisplayModes: ["inline", "fullscreen"] },
  { autoResize: false },
);
const events: unknown[] = [];
for (const name of [
  "toolinputpartial",
  "toolinput",
  "toolresult",
  "toolcancelled",
] as const) {
  app.addEventListener(name, (params) => events.push([name, params]));
}
app.onteardown = () => {
  console.info("fixture: resource-teardown");
  return Promise.resolve({});
};
const button = document.querySelector("button")!;
button.addEventListener("click", () => {
  void app.requestDisplayMode({ mode: "fullscreen" }).then(({ mode }) => {
    button.dataset.mode = mode;
  });
});
async function start() {
  await app.connect();
  await app.sendSizeChanged({ height: 217 });
  document.body.dataset.ready = "true";
}
Object.assign(window, { app, events });
void start();
