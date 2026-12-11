import { test, expect } from '@playwright/test';
import fs from 'node:fs';
// The menu label hides while idle; any pointer movement brings it back down.
const openMenu = async page => { await page.mouse.move(40, 200); await page.mouse.move(48, 208); await page.getByRole('button', { name: 'メニューを開く' }).click(); };
test.beforeEach(async({page})=>{await page.route('https://*.mapbox.com/**',r=>r.abort());});
for(const path of ['./','console/','console/index.html','performance/','ommf/']) test(`production ${path} opens top modal and excludes development screens`,async({page})=>{
  await page.goto(path);await expect(page).toHaveURL(/\/tarumi-seq\/$/);
  await expect(page.locator('#mode-menu')).toBeVisible();await expect(page.locator('#loading')).toBeHidden();
  await expect(page.locator('.console-readout-carousel,#performance-qr,#phone-link')).toHaveCount(0);
});
test('production CUSTOM and shared QUE links support subpath deployment',async({page})=>{
  await page.clock.setFixedTime(new Date('2026-11-21T10:34:00+09:00'));
  await page.goto('que/?mode=playback&train=23&day=weekday&from=9&to=18');
  await expect(page).toHaveURL(/\/tarumi-seq\/custom\/\?train=23&day=weekday&from=9&to=18/);
  await expect(page.locator('#section-name')).toHaveText('本巣 → 水鳥');
  await expect(page.locator('.custom-station')).toHaveCount(11);
  await expect(page.locator('#journey-clock')).toHaveText('15:43:00');
  await openMenu(page);await expect(page.locator('#mode-menu')).toBeVisible();
  await page.locator('input[value=back]').check();
  await expect(page.locator('#custom-service [data-train="18"]')).toHaveText('樽見発　10:33–11:04');
  await page.locator('#custom-service [data-train="18"]').click();await page.locator('#mode-custom .mode-confirm').click();
  await expect(page).toHaveURL(/\/tarumi-seq\/custom\/\?train=18&day=holiday$/);
  await expect(page.locator('#timeline-slot')).toHaveAttribute('data-state','visible');
  await expect(page.locator('#section-name')).toHaveText('樽見 → 本巣');
  await page.goBack();await expect(page.locator('#section-name')).toHaveText('本巣 → 水鳥');
});
test('production artifacts exclude the Console, QR relay and local exhibit capture',()=>{
  expect(fs.existsSync('dist/performance')).toBe(false);
  expect(fs.existsSync('dist/ommf')).toBe(false);
  expect(fs.existsSync('dist/dev/ommf')).toBe(false);
  expect(fs.existsSync('dist/mov')).toBe(false);
  expect(fs.existsSync('dist/data_ommf')).toBe(false);
  const built=fs.readdirSync('dist/assets').filter(n=>n.endsWith('.js')).map(n=>fs.readFileSync('dist/assets/'+n,'utf8')).join('');
  expect(built).not.toContain('performance-qr');expect(built).not.toContain('gps-links');expect(built).not.toContain('request-json');
  expect(built).not.toContain('tarumi-api.santanaruse.workers.dev');
  for (const marker of ['/performance/phone-links', 'performance-picker', '/ommf/publish', '/ommf/subscribe', '/ommf-show/ws', 'tarumi.ommf.cue', 'setCaptureHandleConfig', 'Page.startScreencast', 'image2pipe', '__ommfSync', '__ommfReplica']) {
    expect(built).not.toContain(marker);
  }
  expect(fs.readFileSync('dist/index.html','utf8')).not.toContain('request-json');
});
