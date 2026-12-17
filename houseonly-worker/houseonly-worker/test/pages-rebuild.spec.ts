import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { pideRebuild, PAGES_REBUILD_LAST_RUN_KEY } from "../src/lib/pages-rebuild";

const HOOK = "https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/secreto-123";
const conHook = () => ({ SYNC_STATE: env.SYNC_STATE, PAGES_DEPLOY_HOOK: HOOK });
const ultimo = () => env.SYNC_STATE.get(PAGES_REBUILD_LAST_RUN_KEY);

describe("pideRebuild", () => {
	beforeEach(() => env.SYNC_STATE.delete(PAGES_REBUILD_LAST_RUN_KEY));
	afterEach(() => vi.restoreAllMocks());

	it("sin hook (staging) no llama a nadie ni escribe", async () => {
		const f = vi.spyOn(globalThis, "fetch");
		expect(await pideRebuild({ SYNC_STATE: env.SYNC_STATE })).toBeNull();
		expect(f).not.toHaveBeenCalled();
		expect(await ultimo()).toBeNull();
	});

	it("un solo POST, y apunta el resultado sin la URL", async () => {
		const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
		expect(await pideRebuild(conHook())).toEqual({ ok: true, status: 200 });
		expect(f).toHaveBeenCalledTimes(1);
		expect(f.mock.calls[0][0]).toBe(HOOK);
		expect(f.mock.calls[0][1]?.method).toBe("POST");
		expect(await ultimo()).not.toContain("secreto-123");
	});

	it("si falla no lanza, no reintenta y no filtra la URL", async () => {
		const f = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError(`fetch failed ${HOOK}`));
		expect(await pideRebuild(conHook())).toEqual({ ok: false, error: "TypeError" });
		expect(f).toHaveBeenCalledTimes(1);
		expect(await ultimo()).not.toContain("secreto-123");
		f.mockResolvedValue(new Response("no", { status: 404 }));
		expect(await pideRebuild(conHook())).toEqual({ ok: false, status: 404 });
	});
});
