import path from "node:path";
import { definePluginEntry, emptyPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { parseDocReviewConfig } from "./src/config.js";
import { registerDocReviewMethods } from "./src/rpc.js";
import { DocReviewService } from "./src/service.js";
import { createDocReviewTools } from "./src/tools.js";

export default definePluginEntry({
  id: "docreview",
  name: "OpenReview",
  description:
    "Review documents in place: annotations with agent pre-annotation, per-remark triage, speech mapping and a versioned edited revision.",
  configSchema: emptyPluginConfigSchema(),
  register(api) {
    const config = parseDocReviewConfig(api.pluginConfig);
    let service: DocReviewService | undefined;
    const requireService = (): DocReviewService => {
      if (!service) {
        throw new Error("OpenReview is not started yet; the plugin service has not been admitted");
      }
      return service;
    };

    api.registerService({
      id: "docreview",
      apiVersion: 2,
      start: async (ctx) => {
        const next = new DocReviewService({
          dataDir: config.dataDir ?? path.join(ctx.stateDir, "docreview"),
          fileRoots: config.fileRoots,
          defaultAuthor: config.defaultAuthor,
          preAnnotationRequired: config.preAnnotationRequired,
        });
        await next.init();
        service = next;
      },
      stop: async () => {
        service = undefined;
      },
    });

    for (const tool of createDocReviewTools(requireService)) {
      api.registerTool(tool);
    }
    registerDocReviewMethods(api, requireService);
  },
});
