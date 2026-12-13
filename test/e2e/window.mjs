// Drives one package window in a real DSM desktop as an administrator: open, toolbar, folder
// dialog and move, phone access, a hung app's Restart, silent re-login after the bridge loses its
// sessions, and the stopped state. Usage: node window.mjs <package-id> <DSM app class>
import { chromium, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  HTTPS,
  OUTPUT,
  accessDialog,
  appFrame,
  checkPackage,
  enterCredentials,
  guest,
  launch,
  logger,
  signIn,
  waitForApp,
  wrapperFrame,
  wrapperText,
} from "./lib.mjs";

const [id, app] = process.argv.slice(2);
if (!id || !app) {
  console.error("usage: node window.mjs <package-id> <SYNO.SDS.X.Instance>");
  process.exit(2);
}
checkPackage(id, app);
const log = logger();
const shot = (name) => `${OUTPUT}${id}-${name}.png`;
const browser = await chromium.launch();
const { page } = await signIn(browser, HTTPS);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
let failed = 0;
let frozen = false;
let stoppedByTest = false;
const check = (label, ok, detail = "") => {
  log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed++;
};

try {
  // 1. open
  await launch(page, app);
  await waitForApp(page, id, log, "open", 900);
  await page.screenshot({ path: shot("1-open") });
  const status = await wrapperFrame(page, id).evaluate(async () => {
    const token = window.parent._S("SynoToken");
    const response = await fetch("status.cgi", {
      headers: { "X-SYNO-TOKEN": token },
    });
    return response.json();
  });
  const hasOutput = "outputDir" in status;
  // Apps running as the package user also offer Folder access, so they get the Manage menu too.
  const access = await wrapperFrame(page, id).evaluate(async () => {
    const token = window.parent._S("SynoToken");
    const response = await fetch("access.cgi", {
      headers: { "X-SYNO-TOKEN": token },
    });
    return response.json();
  });
  const hasMenu = hasOutput || (access.folders || []).length > 0;
  // Package-user apps automatically open this modal on launch and after a folder change.
  // access.mjs exercises its permissions separately.
  const closeAccess = async () => {
    if (!access.folders?.some((folder) => !(folder.exists && folder.read && folder.write))) return;
    const dialog = accessDialog(page);
    await dialog.locator("button", { hasText: "Close" }).click({ timeout: 60_000 });
    await dialog.waitFor({ state: "hidden" });
  };
  await closeAccess();
  log(
    `status: ${status.state}, reachable ${status.reachable}, framework ${status.framework || "?"}, output ${hasOutput}`,
  );

  // 2. window chrome: no help, one admin control
  const win = page
    .locator(".x-window")
    .filter({ has: page.locator(`iframe[src*="/${id}/app.html"]`) })
    .first();
  const tools = await win
    .locator(".x-window-header .x-tool")
    .evaluateAll((els) =>
      els
        .filter((el) => el.offsetParent)
        .map((el) => el.getAttribute("aria-label") || el.className),
    );
  check("no help button", !tools.some((tool) => /help/i.test(tool)), tools.join(", "));
  const toolbar = (
    await win
      .locator(".x-toolbar")
      .first()
      .innerText()
      .catch(() => "")
  )
    .trim()
    .replace(/\s+/g, " ");
  await page.waitForTimeout(1000);
  const title = (
    await win
      .locator(".x-window-header-text")
      .first()
      .innerText()
      .catch(() => "")
  ).trim();
  check("the title names no state once the app is shown", !title.includes("·"), title);
  check("admin toolbar", hasMenu ? toolbar === "Manage" : toolbar === "Open on phones…", toolbar);

  if (hasMenu) {
    // A click in the app lands in its frame, which DSM's menu handling never sees.
    await win.locator(".x-toolbar button", { hasText: "Manage" }).click();
    await page.locator(".x-menu:visible").first().waitFor();
    // Keep clear of DSM's resize handle along the left edge.
    await win.locator(`iframe[src*="/${id}/app.html"]`).click({ position: { x: 24, y: 200 } });
    await page.waitForTimeout(500);
    check(
      "a click in the app closes the Manage menu",
      (await page.locator(".x-menu:visible").count()) === 0,
    );
  }

  // 2b. the app on its own in a browser tab, from the title bar. The tab survives a reload, and its
  // own address, for a bookmark or after DSM's session ended, goes through DSM's sign-in.
  const tabButton = win.locator(".x-window-header .x-tool-bridge-tab");
  const tabX = (await tabButton.boundingBox())?.x ?? -1;
  const minimizeX = (await win.locator(".x-window-header .x-tool-minimize").boundingBox())?.x ?? -1;
  check(
    "the title bar offers a new tab, left of Minimize",
    (await tabButton.getAttribute("aria-label")) === "Open in new tab" &&
      tabX >= 0 &&
      tabX < minimizeX,
  );
  const header = await win.locator(".x-window-header").first().boundingBox();
  await page.screenshot({
    path: shot("2-title-bar"),
    clip: { x: header.x + header.width - 200, y: header.y, width: 200, height: header.height },
  });
  const tabAddress = new RegExp(`/3rdparty/${id}/app\\.html\\?lang=\\w+$`);
  const [tab] = await Promise.all([page.context().waitForEvent("page"), tabButton.click()]);
  await tab.waitForURL(tabAddress);
  await waitForApp(tab, id, log, "new tab", 120);
  const fullPage = await tab.evaluate(() => {
    const frame = document.getElementById("frame");
    return frame.offsetWidth === innerWidth && frame.offsetHeight === innerHeight && !window.opener;
  });
  check("the tab shows the app full page, without DSM's token in its address", fullPage, tab.url());
  await tab.screenshot({ path: shot("2-tab") });
  await tab.reload();
  await waitForApp(tab, id, log, "tab reload", 120);
  check("the tab survives a reload", tabAddress.test(tab.url()), tab.url());
  const bookmark = await page.context().newPage();
  await bookmark.goto(`${HTTPS}/webman/3rdparty/${id}/app.html`);
  await bookmark.waitForURL(tabAddress, { timeout: 180_000 });
  await waitForApp(bookmark, id, log, "bookmark", 120);
  check("a bookmarked tab gets a new token through DSM", true);
  await Promise.all([tab.close(), bookmark.close()]);
  const signedOut = await browser.newContext({ ignoreHTTPSErrors: true });
  const visitor = await signedOut.newPage();
  const dialogs = [];
  visitor.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    dialog.accept().catch(() => {});
  });
  await visitor.goto(`${HTTPS}/?launchApp=${app}&launchParam=tab%3D1`);
  await enterCredentials(visitor);
  await visitor.waitForURL(tabAddress, { timeout: 180_000 });
  await waitForApp(visitor, id, log, "after sign-in", 120);
  check(
    "signed out, the tab's address signs in to DSM and opens the tab",
    dialogs.length === 0,
    dialogs.join(", "),
  );
  await signedOut.close();

  async function menuItem(text) {
    if (hasMenu) {
      await win.locator(".x-toolbar button", { hasText: "Manage" }).click();
      await page.locator(".x-menu:visible .x-menu-item", { hasText: text }).click();
    } else {
      await win.locator(".x-toolbar button", { hasText: text }).click();
    }
  }

  // 3. the folder: hint, rejection outside the share, move there and back
  if (hasOutput) {
    const parent = status.outputParent;
    const dialogFor = async () => {
      await menuItem("folder…");
      const dialog = page
        .locator(".x-window:visible")
        .filter({ has: page.locator('button:has-text("Save")') })
        .last();
      await dialog.waitFor();
      return dialog;
    };
    let dialog = await dialogFor();
    const text = (await dialog.innerText()).replace(/\s+/g, " ");
    check(
      "folder dialog explains where folders may be",
      text.includes(`inside ${parent}`),
      text.slice(0, 160),
    );
    await dialog.locator('input[type="text"]').first().fill("/volume1/elsewhere");
    await dialog.locator('button:has-text("Save")').click();
    await page.waitForTimeout(800);
    const invalid = await dialog.locator('.x-form-invalid, [aria-invalid="true"]').count();
    check(
      "a folder outside the share is rejected in the dialog",
      invalid > 0 && (await dialog.isVisible()),
    );
    await page.screenshot({ path: shot("2-folder-invalid") });
    await dialog.locator('button:has-text("Cancel")').click();

    if (!/^\/volume\d+\/[a-zA-Z0-9][\w.-]*$/.test(parent))
      throw new Error("unexpected output share");
    const original = guest(`readlink ${parent}/.${id}-folder`).trim();
    if (!/^[\w-][\w.-]*$/.test(original) || status.outputDir !== `${parent}/${original}`)
      throw new Error("unexpected output path");
    // Test moves between two disposable folders. Don't move existing output, even temporarily.
    const fixture = `bridge-test-${randomUUID()}`;
    const source = `${fixture}/source`;
    const moved = `${fixture}/moved`;
    const marker = `marker-${randomUUID()}.txt`;
    const selectFolder = (target) =>
      wrapperFrame(page, id).evaluate(async (outputDir) => {
        const response = await fetch("settings.cgi", {
          method: "POST",
          headers: { "X-SYNO-TOKEN": window.parent._S("SynoToken") },
          body: JSON.stringify({ outputDir, moveExisting: false }),
        });
        if ((await response.json()).outputDir !== outputDir)
          throw new Error(`failed selecting ${outputDir}`);
      }, `${parent}/${target}`);
    guest(`mkdir ${parent}/${fixture}`);
    try {
      guest(
        `mkdir ${parent}/${source} ${parent}/${moved} && (set -C; echo e2e > ${parent}/${source}/${marker})`,
      );
      await selectFolder(source);
      for (const target of [moved, source]) {
        dialog = await dialogFor();
        await dialog.locator('input[type="text"]').first().fill(`${parent}/${target}`);
        await dialog.locator('button:has-text("Save")').click();
        const at = Date.now();
        await dialog.waitFor({ state: "hidden", timeout: 300_000 });
        await waitForApp(page, id, log, `move to ${target}`);
        await closeAccess();
        const there = guest(
          `readlink ${parent}/.${id}-folder; grep -c '^e2e$' ${parent}/${target}/${marker} || true`,
        )
          .trim()
          .split("\n");
        check(
          `moved to ${target}`,
          there[0] === target && there[1] === "1",
          `${Math.round((Date.now() - at) / 1000)}s`,
        );
      }
    } finally {
      const active = guest(`readlink ${parent}/.${id}-folder`).trim();
      if (active === moved || active === source) await selectFolder(original);
      if (guest(`readlink ${parent}/.${id}-folder`).trim() !== original)
        throw new Error("original output folder not restored");
      guest(
        `rm -f ${parent}/${source}/${marker} ${parent}/${moved}/${marker} && rmdir ${parent}/${source} ${parent}/${moved} ${parent}/${fixture}`,
      );
    }
  }

  // 4. phone access: show the Login Portal address, turning it on when it is off
  await menuItem("Open on phones…");
  const phone = page
    .locator(".x-window:visible")
    .filter({ hasText: "Phones and browser tabs" })
    .last();
  const turnOn = phone.locator('button:has-text("Turn on")');
  const turnOff = phone.locator('button:has-text("Turn off")');
  await phone
    .locator("button:visible")
    .filter({ hasText: /^Turn (on|off)$/ })
    .waitFor();
  if (await turnOn.isVisible()) await turnOn.click();
  await turnOff.waitFor({ timeout: 60_000 });
  const phoneText = (await phone.innerText()).replace(/\s+/g, " ");
  check("phone dialog shows the address", phoneText.includes(`/${id}/`), phoneText.slice(0, 200));
  await page.screenshot({ path: shot("3-phone") });
  // DSM regenerates its nginx config a moment after a change
  const waitForPortal = async (status) => {
    await expect
      .poll(
        () =>
          page.evaluate(
            async (path) => (await fetch(path, { cache: "no-store" })).status,
            `/${id}/`,
          ),
        { timeout: 60_000 },
      )
      .toBe(status);
  };
  await waitForPortal(200);
  await turnOff.click();
  await turnOn.waitFor({ timeout: 60_000 });
  const offText = (await phone.innerText()).replace(/\s+/g, " ");
  await waitForPortal(404);
  check("turning the address off removes it", !offText.includes(`/${id}/`), "HTTP 404");
  await turnOn.click();
  await turnOff.waitFor({ timeout: 60_000 });
  await waitForPortal(200);
  check("turning it on again brings the address back", true, "HTTP 200");
  await phone.locator('button:has-text("Close")').click();

  // 5. a hung app: freeze it from the host (inside, the kernel ignores signals to PID 1)
  frozen = true;
  guest(`for p in $(docker top ${id} -o pid | tail -n +2); do kill -STOP $p; done`);
  await wrapperFrame(page, id).evaluate(() => location.reload());
  const restart = () => wrapperFrame(page, id).getByRole("button", { name: /^Restart/ });
  for (
    let i = 0;
    i < 240 &&
    !(await restart()
      .isVisible()
      .catch(() => false));
    i++
  )
    await page.waitForTimeout(1000);
  check(
    "a hung app offers Restart",
    await restart()
      .isVisible()
      .catch(() => false),
    await wrapperText(page, id),
  );
  await page.screenshot({ path: shot("4-hung") });
  await restart().click();
  await waitForApp(page, id, log, "after restart");
  frozen = false;

  // 6. the bridge restarts and forgets every session; the app must come back without a sign-in page
  guest(`docker restart ${id}-bridge >/dev/null`);
  for (let i = 0; i < 60; i++) {
    const up = guest(
      `curl -s -o /dev/null -w "%{http_code}" --unix-socket /var/packages/${id}/var/control.sock http://localhost/health || true`,
    ).trim();
    if (up === "200") break;
    await page.waitForTimeout(1000);
  }
  await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/__bridge_login") && response.status() === 204,
    ),
    appFrame(page, id).evaluate(() => location.reload()),
  ]);
  await waitForApp(page, id, log, "re-login", 90);
  check("silent re-login after the bridge restarted", true);

  // 7. stopped app: Start in the window
  stoppedByTest = true;
  guest(`docker stop ${id} >/dev/null`);
  await wrapperFrame(page, id).evaluate(() => location.reload());
  let stopped = "";
  for (let i = 0; i < 60 && !/not running/.test(stopped); i++) {
    stopped = await wrapperText(page, id);
    await page.waitForTimeout(1000);
  }
  check("a stopped app says so and offers Start", /not running/.test(stopped), stopped);
  await wrapperFrame(page, id)
    .getByRole("button", { name: /^Start/ })
    .click();
  await waitForApp(page, id, log, "start");
  stoppedByTest = false;
  await page.screenshot({ path: shot("5-started") });

  const real = errors.filter((message) => !/redundant navigation/.test(message));
  check("no page errors", real.length === 0, real.join(" | "));
} catch (error) {
  failed++;
  log(`FAIL ${error.message.slice(0, 1200)}`);
  await page.screenshot({ path: shot("error") }).catch(() => {});
} finally {
  await browser.close();
  if (frozen) guest(`for p in $(docker top ${id} -o pid | tail -n +2); do kill -CONT $p; done`);
  if (stoppedByTest) guest(`docker start ${id} >/dev/null`);
}
log(failed ? `${id}: ${failed} check(s) failed` : `${id}: all checks passed`);
process.exit(failed ? 1 : 0);
