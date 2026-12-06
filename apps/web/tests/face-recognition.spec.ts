import { test, expect } from "@playwright/test";
import { authenticated, testAccessToken } from "./auth-fixture";
test.beforeEach(async ({ page, context }) => {
  await authenticated(page);
  await page.route("**/v1/rooms/auth/me", route => route.fulfill({ json: { id: "00000000-0000-4000-8000-000000000001", username: "photo-tester", role: "RECONSTRUCTOR", disabled: false } }));
  await context.addCookies([{ name: "room_access_token", value: testAccessToken, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Strict" }]);
});

test("the owner turns face recognition of a finished avatar off and on again", async ({ page }) => {
  const id = "33333333-3333-4333-8333-333333333333", posted: unknown[] = [];
  const job = { state: "done", stage: "rig", createdAt: "2026-11-20T10:00:00Z", startedAt: "2026-11-20T10:00:00Z", finishedAt: "2026-11-20T10:30:00Z", error: null, stages: [], result: null };
  const capture = (enabled: boolean) => ({ id, created_at: "2026-11-20T09:00:00Z", kind: "video", photo_count: 0, frame_count: 40, status: "photos_ready", job, face_recognition: { enabled, updated_at: enabled ? null : "2026-12-06T10:00:00Z" } });
  await page.route("**/v1/photo-captures", route => route.fulfill({ json: [capture(true)] }));
  await page.route(`**/v1/photo-captures/${id}/photos/*`, route => route.fulfill({ status: 404 }));
  await page.route(`**/v1/photo-captures/${id}/face-recognition`, async route => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON() as { enabled: boolean };
    posted.push(body);
    await route.fulfill({ json: capture(body.enabled) });
  });
  await page.goto("/#photos");
  const toggle = page.getByRole("checkbox", { name: "Recognise me by face in rooms" });
  await expect(toggle).toBeChecked();
  // The box follows the server's answer, not the click, so click and wait rather than uncheck() (which demands an instant change).
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect.poll(() => posted).toEqual([{ enabled: false }]);
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect.poll(() => posted).toEqual([{ enabled: false }, { enabled: true }]);
});
