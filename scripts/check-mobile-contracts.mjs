import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const fixture = name => JSON.parse(read('tests/mobile-contracts/' + name + '.json'))
const kotlin = read('android/app/src/main/java/com/dsc/android/ui/oneui/OneUiColor.kt')
const catalog = read('ios/scripts/prepare.py')
const colors = fixture('colors')
const luminance = rgb => rgb.match(/../g).reduce((sum, hex, i) => {
  const v = parseInt(hex, 16) / 255
  return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
}, 0)
for (const [name, [light, dark]] of Object.entries(colors)) {
  assert.ok(catalog.includes('"' + name + '": ("' + light + '", "' + dark + '")'), name)
  const field = { BrandAccent: 'accent', GroupSurface: 'group', ActionLabel: 'textOnAccent' }[name] || name[0].toLowerCase() + name.slice(1)
  for (const [index, mode] of ['Light', 'Dark'].entries()) {
    const theme = kotlin.split('val OneUi' + mode + 'Colors = OneUiColors(')[1].split('\n)')[0]
    const actual = name.startsWith('Series')
      ? [...theme.split('chartSeries = listOf(')[1].matchAll(/0x([\dA-F]{6})/g)][Number(name.at(-1))][1]
      : theme.split(field + ' = hex(0x')[1]?.slice(0, 6)
    assert.equal(actual, colors[name][index], name + mode)
  }
  if (/^Text|Content$|ActionLabel/.test(name)) {
    for (const i of [0, 1]) {
      const bg = name === 'ActionLabel' ? colors.ActionFill : colors.GroupSurface
      const [low, high] = [luminance(bg[i]), luminance(colors[name][i])].sort((a, b) => a - b)
      assert.ok((high + 0.05) / (low + 0.05) >= 4.5, name)
    }
  }
}
for (const { samples, bucket, segments, cursor, value } of fixture('charts')) {
  const points = new Map(samples)
  const sorted = [...points.keys()].sort((a, b) => a - b)
  const groups = []
  let nearest
  for (const t of sorted) {
    if (!groups.length || t - groups.at(-1).at(-1) >= 2 * bucket) groups.push([])
    groups.at(-1).push(t)
    if (Math.abs(t - cursor) <= bucket / 2 &&
        (nearest === undefined || Math.abs(t - cursor) < Math.abs(nearest - cursor))) nearest = t
  }
  assert.deepEqual(groups, segments)
  assert.equal(points.get(nearest) ?? null, value)
}
const code = version => {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return -1
  const [a, b, c] = version.split('.').map(Number)
  return a > 2099 || b > 99 || c > 9999 ? -1 : a * 1000000 + b * 10000 + c
}
for (const row of fixture('updates')) {
  // Fixtures model the numeric release train. Native tests also cover SemVer suffixes and APK trust.
  const eligible = row.releases.filter(r => r.apk && (!r.prerelease || row.subscription !== 'stable')
    && code(r.version) > Math.max(code(row.installed), row.installedCode))
  assert.equal(eligible.sort((a, b) => code(b.version) - code(a.version))[0]?.version ?? null, row.expected)
}
const { devices, now, limits, expected } = fixture('fleet')
const online = devices.filter(d => d.online === true)
const counts = online.map(d => Number(now - d.seen > 180)
  + Object.keys(limits).filter(key => d[key] != null && d[key] >= limits[key]).length)
assert.deepEqual({
  issues: counts.reduce((a, b) => a + b, 0), affectedOnline: counts.filter(Boolean).length,
  offline: devices.filter(d => d.online === false).length,
  unknown: devices.filter(d => d.online == null).length, checked: online.length
}, expected)
assert.match(read('ios/Config/Project.xcconfig'), /^IPHONEOS_DEPLOYMENT_TARGET = 17\.0$/m)
console.log('Mobile fixtures passed: updates, telemetry, gaps, color pairs and contrast')
