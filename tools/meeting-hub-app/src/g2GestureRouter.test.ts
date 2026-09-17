import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeG2Gesture, G2GestureRouter } from './g2GestureRouter.ts'

const ids = { click: 0, swipeUp: 1, swipeDown: 2, doublePress: 3, longPress: 9, longPressRelease: 10 }
const legacyIds = { click: 0, swipeUp: 1, swipeDown: 2, doublePress: 3 }

test('a sustained press still reaches the app on Even App 2.2.9', () => {
  // Before this, holding the touchbar a fraction too long produced an explicit
  // unrecognised event type, the decoder returned null, and the button on the
  // glasses did nothing at all.
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 10 } }, ids), 'press')
  assert.equal(decodeG2Gesture({ listEvent: { eventType: 10 } }, ids), 'press')
  assert.equal(decodeG2Gesture({ textEvent: { eventType: 9 } }, ids), 'hold_start')

  // The action belongs to the release, so the hold itself changes nothing and
  // does not disturb press or swipe timing.
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  const hold = router.consumeGesture('hold_start')
  assert.equal(hold.accepted, false)
  assert.equal(hold.reason, 'hold')
  now += 900
  assert.equal(router.consumeGesture('press').accepted, true, 'the release opens the screen')

  // Firmware that sends CLICK alongside the release must not double-fire.
  now += 40
  assert.equal(router.consumeGesture('press').reason, 'duplicate')

  // An older host never emits 9/10, and nothing about it changes.
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 10 } }, legacyIds), null)
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 0 } }, legacyIds), 'press')
})

test('decodes explicit gestures from every supported envelope with precedence', () => {
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 0 } }, ids), 'press')
  assert.equal(decodeG2Gesture({ textEvent: { eventType: 1 } }, ids), 'swipe_up')
  assert.equal(decodeG2Gesture({ listEvent: { eventType: 2 } }, ids), 'swipe_down')
  assert.equal(decodeG2Gesture({ jsonData: { eventType: 2 } }, ids), 'swipe_down')
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 0 }, textEvent: { eventType: 3 } }, ids), 'double_press')
})

test('uses omitted zero only inside a real, plausible input envelope', () => {
  assert.equal(decodeG2Gesture({ sysEvent: {} }, ids), 'press')
  assert.equal(decodeG2Gesture({ textEvent: {} }, ids), 'press')
  assert.equal(decodeG2Gesture({ listEvent: {} }, ids), 'press')
  assert.equal(decodeG2Gesture({ jsonData: { eventSource: 1 } }, ids), 'press')
  assert.equal(decodeG2Gesture({}, ids), null)
  assert.equal(decodeG2Gesture({ audioEvent: { audioPcm: [1] }, sysEvent: {} }, ids), null)
  assert.equal(decodeG2Gesture({ sysEvent: { lifecycle: 'foreground' } }, ids), null)
  assert.equal(decodeG2Gesture({ sysEvent: { eventType: 7 } }, ids), null)
})

test('same-direction swipes cannot skip while a deliberate reversal stays responsive', () => {
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  assert.equal(router.consumeGesture('swipe_down').accepted, true)
  now += 100
  assert.equal(router.consumeGesture('swipe_down').accepted, false)
  now += 1
  assert.equal(router.consumeGesture('swipe_up').accepted, true)
})

test('press duplicates and post-render phantom scrolls are independently rejected', () => {
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  assert.equal(router.consumeGesture('press').accepted, true)
  now += 50
  assert.equal(router.consumeGesture('press').reason, 'duplicate')
  now += 300
  router.notifyTextRender()
  now += 40
  assert.equal(router.consumeGesture('swipe_down').accepted, true)
  now += 300
  router.notifyTextRender()
  now += 40
  assert.equal(router.consumeGesture('swipe_down').reason, 'post_render')
  router.armImmediateSwipe()
  assert.equal(router.consumeGesture('swipe_down').accepted, true)
})

test('a self-driven frame cannot swallow the escape swipe, but bursts stay suppressed', () => {
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  router.notifyTextRender() // boot frame consumes the one-off bypass
  now += 40
  assert.equal(router.consumeGesture('swipe_down').accepted, true)

  // The meeting clock / voice progress repaints while the user is swiping.
  now += 400
  router.notifyTextRender()
  router.clearRenderCooldown()
  now += 10
  assert.equal(router.consumeGesture('swipe_up').accepted, true, 'escape is never hidden by an app-driven render')

  // A same-direction burst from the firmware is still rejected.
  now += 10
  assert.equal(router.consumeGesture('swipe_up').reason, 'cooldown')

  // Clearing the render window must not re-arm the boot bypass.
  now += 400
  router.notifyTextRender()
  now += 10
  assert.equal(router.consumeGesture('swipe_down').reason, 'post_render')
})

test('first deliberate swipe after the boot frame is never suppressed', () => {
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  router.notifyTextRender()
  now += 40
  assert.equal(router.consumeGesture('swipe_down').accepted, true)
})

test('firmware CLICK followed by DOUBLE_CLICK always delivers Back or Cancel', () => {
  let now = 1000
  const router = new G2GestureRouter(ids, undefined, () => now)
  assert.equal(router.consumeGesture('press').accepted, true)
  now += 40
  assert.equal(router.consumeGesture('double_press').accepted, true)
})

test('a contextual-menu selection is never decoded as a press', () => {
  // The menu event carries { itemID } and no eventType. Under the "CLICK_EVENT
  // is zero and may be omitted" rule that used to read as a press, so choosing
  // Finish from the menu would have opened the confirmation AND confirmed it.
  assert.equal(decodeG2Gesture({ jsonData: { itemID: 101 } }, ids), null)
  assert.equal(decodeG2Gesture({ jsonData: { itemId: 101 } }, ids), null)
  assert.equal(decodeG2Gesture({ jsonData: { Item_ID: 101 } }, ids), null)
  assert.equal(decodeG2Gesture({ jsonData: { menuItemClickEvent: { itemID: 101 } } }, ids), null)
})

test('the omitted-zero click rule still works for a real input envelope', () => {
  // The Windows simulator serializes CLICK_EVENT=0 as an eventSource-only
  // envelope; hardening against menu events must not break that.
  assert.equal(decodeG2Gesture({ listEvent: { containerID: 1, containerName: 'transcript' } }, ids), 'press')
  assert.equal(decodeG2Gesture({ textEvent: { eventType: 0 } }, legacyIds), 'press')
})
