import { describe, expect, it } from "vitest";
import { LEGACY_READING_NEST_URIS } from "./register-resource.js";
import { READING_NEST_URI, TOOL_CONFIGS } from "./register-tools.js";

describe("reading nest resource version", () => {
  it("uses a fresh v80 URI while retaining earlier resources", () => {
    expect(READING_NEST_URI).toBe("ui://ss-reading-nest/app-v80.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v79.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v78.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v77.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v76.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v75.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v74.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v73.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v68.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v67.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v66.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v65.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v64.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v63.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v62.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v60.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v58.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v57.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v56.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v55.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v54.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v53.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v52.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v51.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v50.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v49.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v48.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v47.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v46.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v45.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v44.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v43.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v42.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v41.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v40.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39-hotfix5.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39-hotfix4.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39-hotfix3.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39-hotfix2.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39-hotfix1.html");
    expect(LEGACY_READING_NEST_URIS).toContain("ui://ss-reading-nest/app-v39.html");
    expect(LEGACY_READING_NEST_URIS).not.toContain(READING_NEST_URI);
  });

  it("points the primary v80 resource hint at the fresh URI", () => {
    const meta = TOOL_CONFIGS.open_reading_nest_v80._meta;
    expect(meta.ui.resourceUri).toBe(READING_NEST_URI);
    expect(meta["ui/resourceUri"]).toBe(READING_NEST_URI);
    expect(meta["openai/outputTemplate"]).toBe(READING_NEST_URI);
  });
});
