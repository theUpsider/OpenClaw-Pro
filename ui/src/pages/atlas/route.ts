import { defineSolidPage } from "../../app-route-types.tsx";

export const page = defineSolidPage("atlas", () =>
  import("./atlas-page.tsx").then((module) => module.AtlasPage),
);
