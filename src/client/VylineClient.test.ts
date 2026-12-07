import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseClient } from "@vyline/protocol/stack/base";
import { type NestedArray, Protocols, Thrift } from "@vyline/protocol/stack/thrift";
import type { DesktopProfile } from "../desktop/types.js";
import {
  DEFAULT_DEVICE_MODE,
  loginWithStoredRefreshToken,
  loginWithToken,
} from "./VylineClient.js";

const SYNTHETIC_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJ2ZXIiOjMsInNjcCI6WyJ0YWxrIl0sImlhdCI6MTcwMDAwMDAwMH0.synthetic-sig";
const SYNTHETIC_NEW_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJ2ZXIiOjMsInNjcCI6WyJ0YWxrIl0sImlhdCI6MTcwMDAwMTAwMH0.synthetic-new-sig";
const SYNTHETIC_REFRESH_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJ2ZXIiOjMsInNjcCI6WyJyZWZyZXNoIl19.synthetic-refresh";

const TEST_PROFILE = {
  hosts: { legy: "legy-jp.line-apps.com" },
  identity: {
    appVersion: "26.3.0.3916",
    xLineApplication: "DESKTOPWIN\t26.3.0.3916\tWINDOWS\t10.0.26100-11NT",
    userAgent: "DESKTOP:WINDOWS:10.0.26100-11NT(26.3.0.3916)",
  },
} as unknown as DesktopProfile;

const tempDirs: string[] = [];

async function makeTempStorage(initialData?: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vyline-client-test-"));
  tempDirs.push(dir);
  const path = join(dir, "protocol.json");
  if (initialData) {
    await writeFile(path, JSON.stringify(initialData), "utf8");
  }
  return path;
}

afterEach(async () => {
  mock.restore();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("VylineClient V3 direct LEGY transport", () => {
  test("keeps IOSIPAD as the default device mode", () => {
    expect(DEFAULT_DEVICE_MODE).toBe("IOSIPAD");
  });

  test("sends ANDROIDSECONDARY V3 JWT Talk RPCs directly to /S4 instead of /enc", async () => {
    const wire = new Thrift();
    const seenUrls: string[] = [];
    const seenTokens: Array<string | null> = [];

    spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      seenUrls.push(req.url);
      seenTokens.push(req.headers.get("x-line-access"));
      const body = wire.readThrift(new Uint8Array(await req.arrayBuffer()), Protocols[4]);
      const payload: NestedArray =
        body._info.fname === "getProfile"
          ? [[12, 0, [[11, 1, "u00000000000000000000000000000001"]]]]
          : [[12, 0, []]];
      return new Response(
        new Uint8Array(wire.writeThrift(payload, body._info.fname, Protocols[4])),
      );
    }) as unknown as typeof fetch);

    const storagePath = await makeTempStorage();
    const client = await loginWithToken(SYNTHETIC_JWT, {
      profile: TEST_PROFILE,
      storagePath,
      deviceMode: "ANDROIDSECONDARY",
    });

    expect(client.base.legy.encrypted).toBe(false);
    const profile = await client.base.talk.getProfile();
    expect(profile.mid).toBe("u00000000000000000000000000000001");
    expect(seenUrls.some((url) => url === "https://legy-jp.line-apps.com/S4")).toBe(true);
    expect(seenUrls.some((url) => url.includes("/enc"))).toBe(false);
    expect(seenTokens.some((tok) => tok === SYNTHETIC_JWT)).toBe(true);
  });

  test("loginWithStoredRefreshToken forwards existing authToken and refreshes via /EXT/auth/tokenrefresh/v1", async () => {
    const wire = new Thrift();
    const refreshCalls: Array<{ url: string; accessHeader: string | null }> = [];

    spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      const body = wire.readThrift(new Uint8Array(await req.arrayBuffer()), Protocols[4]);
      if (body._info.fname === "refresh") {
        refreshCalls.push({ url: req.url, accessHeader: req.headers.get("x-line-access") });
        const payload: NestedArray = [
          [
            12,
            0,
            [
              [11, 1, SYNTHETIC_NEW_JWT],
              [10, 2, 360000],
              [10, 4, 1790000000],
              [11, 5, "rotated-refresh-token"],
            ],
          ],
        ];
        return new Response(new Uint8Array(wire.writeThrift(payload, "refresh", Protocols[4])));
      }
      if (body._info.fname === "getProfile") {
        const payload: NestedArray = [[12, 0, [[11, 1, "u00000000000000000000000000000002"]]]];
        return new Response(new Uint8Array(wire.writeThrift(payload, "getProfile", Protocols[4])));
      }
      return new Response(
        new Uint8Array(wire.writeThrift([[12, 0, []]], body._info.fname, Protocols[4])),
      );
    }) as unknown as typeof fetch);

    const storagePath = await makeTempStorage({ refreshToken: SYNTHETIC_REFRESH_JWT });
    const client = await loginWithStoredRefreshToken({
      profile: TEST_PROFILE,
      storagePath,
      deviceMode: "ANDROIDSECONDARY",
      authToken: SYNTHETIC_JWT,
    });

    expect(refreshCalls).toEqual([
      {
        url: "https://legy-jp.line-apps.com/EXT/auth/tokenrefresh/v1",
        accessHeader: SYNTHETIC_JWT,
      },
    ]);
    expect(client.base.authToken).toBe(SYNTHETIC_NEW_JWT);
    expect(await client.base.storage.get("refreshToken")).toBe("rotated-refresh-token");
    expect(await client.base.storage.get("expire")).toBe(1790360000);
    expect(client.base.legy.encrypted).toBe(false);
  });

  test("IOSIPAD QR login uses official createQrCodeForSecure and qrCodeLoginForSecure", async () => {
    const wire = new Thrift();
    const calledMethods: string[] = [];
    let qrLoginRequestFields: Record<number, unknown> | undefined;

    const base = new BaseClient({
      device: "IOSIPAD",
      endpoint: "legy-jp.line-apps.com",
      legy: { encrypted: false },
      fetch: (async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        const body = wire.readThrift(new Uint8Array(await req.arrayBuffer()), Protocols[4]);
        const fname = body._info.fname;
        calledMethods.push(fname);
        if (fname === "createSession") {
          const payload: NestedArray = [[12, 0, [[11, 1, "synthetic-sqr-session"]]]];
          return new Response(new Uint8Array(wire.writeThrift(payload, fname, Protocols[4])));
        }
        if (fname === "createQrCodeForSecure") {
          const payload: NestedArray = [
            [
              12,
              0,
              [
                [11, 1, "line://au/q/synthetic"],
                [8, 2, 2],
                [8, 3, 150],
                [11, 4, "synthetic-nonce-32chars"],
              ],
            ],
          ];
          return new Response(new Uint8Array(wire.writeThrift(payload, fname, Protocols[4])));
        }
        if (fname === "qrCodeLoginForSecure") {
          qrLoginRequestFields = body.data[1] as Record<number, unknown>;
          const payload: NestedArray = [
            [
              12,
              0,
              [
                [11, 1, "synthetic-qr-cert"],
                [11, 2, "synthetic-v1-opaque-token"],
                [10, 3, 1790000000],
                [11, 5, "u00000000000000000000000000000003"],
              ],
            ],
          ];
          return new Response(new Uint8Array(wire.writeThrift(payload, fname, Protocols[4])));
        }
        return new Response(new Uint8Array(wire.writeThrift([[12, 0, []]], fname, Protocols[4])));
      }) as unknown as typeof fetch,
    });
    spyOn(base.e2ee, "registerE2EEKeyPair").mockResolvedValue(undefined as never);

    await base.loginProcess.withQrCode();

    expect(calledMethods).toEqual([
      "createSession",
      "createQrCodeForSecure",
      "checkQrCodeVerified",
      "verifyCertificate",
      "qrCodeLoginForSecure",
    ]);
    expect(qrLoginRequestFields).toEqual({
      1: "synthetic-sqr-session",
      2: "iPad",
      3: true,
      4: "synthetic-nonce-32chars",
    });
    expect(base.authToken).toBe("synthetic-v1-opaque-token");
    expect(await base.storage.get("qrCert")).toBe("synthetic-qr-cert");
  });
});
