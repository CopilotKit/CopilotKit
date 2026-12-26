import { index, route } from "@react-router/dev/routes";
import type { RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/chat.tsx"),
  route("gallery", "routes/gallery.tsx"),
  route("api/copilotkit/*", "routes/api.copilotkit.$.tsx"),
] satisfies RouteConfig;
