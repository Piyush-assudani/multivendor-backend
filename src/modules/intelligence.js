import { check } from '../lib/check.js';
import { missing } from '../lib/errors.js';

const DAY_MS = 86_400_000;

/**
 * Zomato-inspired operational intelligence:
 * 1. Client telemetry & device trust/risk scoring (mock GPS, root, VPN, multi-account device sharing)
 * 2. Dynamic KPT (Kitchen Prep Time) accuracy, delay alerts, and actionable partner growth tips
 * 3. Personalised 1-tap reorder & kitchen affinity scoring using exponential recency decay
 */
export function makeIntelligence({ db, redis, live }) {
  /** Records client-side device & location signals and computes a 0-100 risk score. */
  async function recordSignals(session, body, req, ip) {
    const h = req?.headers ?? {};
    const deviceId = check.text(body.deviceId ?? h['x-device-id'] ?? '', 'Device ID', { max: 80 });
    const appVersion = check.text(body.appVersion ?? h['x-app-version'] ?? '', 'App version', { max: 32 });
    const networkType = check.text(body.networkType ?? h['x-network-type'] ?? '', 'Network', { max: 24 }).toUpperCase();
    const language = check.text(body.language ?? h['x-app-language'] ?? '', 'Language', { max: 16 });
    const isRooted = Boolean(body.isRooted ?? (h['x-device-rooted'] === '1' || h['x-device-rooted'] === 'true'));
    const vpnActive = Boolean(body.vpnActive ?? (h['x-vpn-active'] === '1' || h['x-vpn-active'] === 'true'));
    const mockLocation = Boolean(body.mockLocation ?? (h['x-mock-location'] === '1' || h['x-mock-location'] === 'true'));
    const gpsEnabled = body.gpsEnabled !== undefined ? Boolean(body.gpsEnabled) : h['x-device-gps-enabled'] !== '0';

    const numOrNull = (v, min, max) => {
      const n = Number(v);
      return v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : null;
    };
    const lat = numOrNull(body.lat ?? h['x-present-lat'], -90, 90);
    const lng = numOrNull(body.lng ?? h['x-present-lng'], -180, 180);
    const accuracyM = numOrNull(body.accuracyM ?? h['x-present-accuracy'], 0, 100_000);
    const batteryPct = numOrNull(body.batteryPct ?? h['x-battery-level'], 0, 100);
    const upiApps = Array.isArray(body.upiApps) ? body.upiApps.slice(0, 12).map((x) => String(x).slice(0, 40)) : [];

    const kind = session?.kind ?? 'guest';
    const personId = session?.id ?? 0;

    // Count how many distinct accounts have reported this exact deviceId
    let sharedAccounts = 1;
    if (deviceId && personId) {
      const others = await db.distinct('device_signals', 'person_key', { device_id: deviceId });
      const set = new Set(others);
      set.add(`${kind}:${personId}`);
      sharedAccounts = set.size;
    }

    const flags = [];
    let risk = 0;
    if (mockLocation) { risk += 45; flags.push('mock_location'); }
    if (isRooted) { risk += 25; flags.push('rooted_device'); }
    if (vpnActive) { risk += 15; flags.push('vpn_active'); }
    if (accuracyM !== null && accuracyM > 250) { risk += 10; flags.push('low_gps_accuracy'); }
    if (sharedAccounts >= 3) { risk += 30; flags.push('multi_account_device'); }
    risk = Math.min(100, risk);

    const key = deviceId ? `${kind}:${personId}:${deviceId}` : `${kind}:${personId}:${ip}`;
    await db.put('device_signals', key, {
      kind,
      person_id: personId,
      person_key: `${kind}:${personId}`,
      device_id: deviceId,
      app_version: appVersion,
      network_type: networkType,
      language,
      is_rooted: isRooted,
      vpn_active: vpnActive,
      mock_location: mockLocation,
      gps_enabled: gpsEnabled,
      lat,
      lng,
      accuracy_m: accuracyM,
      battery_pct: batteryPct,
      upi_apps: upiApps,
      shared_accounts: sharedAccounts,
      risk,
      flags,
      ip: ip ?? '',
      at: Date.now(),
      ttl_at: new Date(),
    });

    if (risk >= 45 && kind === 'rider' && mockLocation) {
      live.staff('risk', { kind, id: personId, risk, flags });
    }
    return { risk, flags, sharedAccounts };
  }

  /** Admin view of flagged / high-risk devices and accounts. */
  async function riskList(minRisk = 25) {
    const rows = await db.list('device_signals', { risk: { $gte: minRisk } }, { sort: { risk: -1, at: -1 }, limit: 100 });
    return {
      flagged: rows.map((r) => ({
        kind: r.kind,
        personId: r.person_id,
        deviceId: r.device_id,
        risk: r.risk,
        flags: r.flags,
        sharedAccounts: r.shared_accounts,
        networkType: r.network_type,
        appVersion: r.app_version,
        at: r.at,
      })),
    };
  }

  /** Dynamic KPT (Kitchen Prep Time) analytics & growth tips for a restaurant partner. */
  async function partnerInsights(restaurantId) {
    const r = await db.one('restaurants', { id: restaurantId }) ?? missing();
    const [recent, active, dishes] = await Promise.all([
      db.list('orders', { restaurant_id: restaurantId, status: 'delivered', accepted_at: { $type: 'number' }, ready_at: { $type: 'number' } }, { sort: { id: -1 }, limit: 50, project: { accepted_at: 1, ready_at: 1, prep_minutes: 1, total: 1 } }),
      db.list('orders', { restaurant_id: restaurantId, status: 'accepted', accepted_at: { $type: 'number' } }, { sort: { id: 1 }, limit: 50, project: { accepted_at: 1, prep_minutes: 1 } }),
      db.list('dishes', { restaurant_id: restaurantId, deleted_at: null }, { project: { image: 1, available: 1, sold: 1, name: 1 } }),
    ]);

    const samples = recent
      .map((o) => ({ actual: Math.max(1, Math.round((o.ready_at - o.accepted_at) / 60_000)), promised: o.prep_minutes || r.prep_minutes || 20 }))
      .filter((x) => x.actual <= 180);

    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
    const actualKptMins = avg(samples.map((x) => x.actual));
    const promisedKptMins = avg(samples.map((x) => x.promised)) ?? r.prep_minutes;
    const onTimeCount = samples.filter((x) => x.actual <= x.promised + 3).length;
    const onTimeRate = samples.length ? Math.round((onTimeCount / samples.length) * 100) : null;
    const delays = samples.map((x) => Math.max(0, x.actual - x.promised)).filter((d) => d > 0);
    const avgDelayMins = avg(delays) ?? 0;

    const now = Date.now();
    const lateAlerts = active
      .map((o) => {
        const elapsed = Math.floor((now - o.accepted_at) / 60_000);
        const over = elapsed - (o.prep_minutes || r.prep_minutes || 20);
        return over > 0 ? { orderId: o.id, elapsedMins: elapsed, promisedMins: o.prep_minutes, overMins: over, severity: over >= 10 ? 'extreme' : 'warning' } : null;
      })
      .filter(Boolean);

    const noPhotoCount = dishes.filter((d) => !d.image).length;
    const soldOutCount = dishes.filter((d) => !d.available).length;
    const growthTips = [];
    if (noPhotoCount > 0) growthTips.push({ code: 'add_photos', title: `Add photos to ${noPhotoCount} dishes`, detail: 'Dishes with real photos convert significantly better in search and menu views.' });
    if (actualKptMins !== null && actualKptMins - r.prep_minutes >= 5) growthTips.push({ code: 'update_kpt', title: `Update default prep time to ~${Math.round(actualKptMins)} mins`, detail: `Your recent orders averaged ${actualKptMins} mins vs ${r.prep_minutes} mins promised. Accurate KPT reduces rider wait and cancellations.` });
    if (onTimeRate !== null && onTimeRate < 75) growthTips.push({ code: 'use_rush_mode', title: 'Turn on Rush Mode during peak hours', detail: `Only ${onTimeRate}% of recent orders were ready on time. Adding +10 mins during rush protects your rating.` });
    if (soldOutCount > 0 && dishes.length > 0 && soldOutCount / dishes.length > 0.25) growthTips.push({ code: 'restock_menu', title: `${soldOutCount} dishes are marked sold out`, detail: 'Restocking popular items brings back repeat customers.' });
    if (!r.image) growthTips.push({ code: 'cover_photo', title: 'Add a restaurant cover photo', detail: 'A clear hero image improves click-through from the home screen.' });

    return {
      kpt: {
        sampleSize: samples.length,
        defaultPrepMins: r.prep_minutes,
        actualKptMins,
        promisedKptMins,
        onTimeRate,
        avgDelayMins,
      },
      lateAlerts,
      menuHealth: { totalDishes: dishes.length, noPhotoCount, soldOutCount },
      growthTips,
    };
  }

  /** Personalised 1-tap reorder dishes and top kitchens using exponential recency decay. */
  async function forYou(userId) {
    const past = await db.list('orders', { user_id: userId, status: 'delivered' }, { sort: { id: -1 }, limit: 60, project: { restaurant_id: 1, items: 1, delivered_at: 1, placed_at: 1 } });
    if (!past.length) return { reorderDishes: [], favouriteKitchens: [] };

    const now = Date.now();
    const dishScore = new Map();
    const restScore = new Map();

    for (const o of past) {
      const ageDays = Math.max(0, (now - (o.delivered_at || o.placed_at || now)) / DAY_MS);
      const weight = Math.exp(-ageDays / 21); // 21-day half-decay window
      restScore.set(o.restaurant_id, (restScore.get(o.restaurant_id) ?? 0) + weight);
      for (const item of o.items ?? []) {
        const dishId = item.dishId ?? item.dish_id;
        if (!dishId) continue;
        const prev = dishScore.get(dishId) ?? { score: 0, count: 0, restaurantId: o.restaurant_id };
        prev.score += weight * Math.min(3, item.qty || 1);
        prev.count += item.qty || 1;
        dishScore.set(dishId, prev);
      }
    }

    const topRestIds = [...restScore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id]) => id);
    const topDishIds = [...dishScore.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 20).map(([id]) => id);

    const [rests, dishes] = await Promise.all([
      db.list('restaurants', { id: { $in: topRestIds }, status: 'live' }, { project: { name: 1, image: 1, area: 1, cuisines: 1, pure_veg: 1, prep_minutes: 1, open: 1, stars: 1, reviews: 1 } }),
      db.list('dishes', { id: { $in: topDishIds }, deleted_at: null, available: true }, { project: { restaurant_id: 1, name: 1, image: 1, diet: 1, price: 1, star: 1 } }),
    ]);

    const restMap = new Map(rests.map((r) => [r.id, r]));
    const favouriteKitchens = topRestIds
      .map((id) => {
        const r = restMap.get(id);
        if (!r) return null;
        return { id: r.id, name: r.name, image: r.image, area: r.area, cuisines: r.cuisines, pureVeg: r.pure_veg, open: r.open, rating: r.reviews ? Math.round((r.stars * 10) / r.reviews) / 10 : null, affinity: Math.round(restScore.get(id) * 100) / 100 };
      })
      .filter(Boolean)
      .slice(0, 6);

    const reorderDishes = dishes
      .filter((d) => restMap.has(d.restaurant_id))
      .map((d) => {
        const st = dishScore.get(d.id);
        const r = restMap.get(d.restaurant_id);
        return { id: d.id, name: d.name, image: d.image, diet: d.diet, price: d.price, orderedCount: st.count, score: Math.round(st.score * 100) / 100, restaurant: { id: r.id, name: r.name, open: r.open } };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 10);

    return { reorderDishes, favouriteKitchens };
  }

  /** Periodic sweeper: fires KPT delay alerts (warning > 5m, extreme > 12m) once per level per order. */
  async function checkDelays() {
    const active = await db.list('orders', { status: 'accepted', accepted_at: { $type: 'number' } }, { limit: 200, project: { restaurant_id: 1, accepted_at: 1, prep_minutes: 1 } });
    const now = Date.now();
    for (const o of active) {
      const elapsed = Math.floor((now - o.accepted_at) / 60_000);
      const over = elapsed - (o.prep_minutes || 20);
      const level = over >= 12 ? 'extreme' : over >= 5 ? 'warning' : null;
      if (!level) continue;
      const dedupeKey = redis.k(`kpt-alert:${o.id}:${level}`);
      if (await redis.client.set(dedupeKey, '1', 'EX', 3600, 'NX')) {
        const payload = { orderId: o.id, restaurantId: o.restaurant_id, elapsedMins: elapsed, promisedMins: o.prep_minutes, overMins: over, severity: level };
        live.to('partner', o.restaurant_id, 'kpt_delay', payload);
        live.staff('kpt_delay', payload);
      }
    }
  }

  /** Floating bottom bar (Aerobar) for customer app: live orders + unrated recent delivery prompt. */
  async function customerAerobar(userId) {
    const [active, recentDelivered] = await Promise.all([
      db.list('orders', { user_id: userId, status: { $in: ['scheduled', 'placed', 'accepted', 'ready', 'picked'] } }, { sort: { id: -1 }, limit: 3, project: { restaurant_id: 1, status: 1, eta_at: 1, total: 1 } }),
      db.list('orders', { user_id: userId, status: 'delivered', delivered_at: { $gt: Date.now() - 7 * DAY_MS } }, { sort: { id: -1 }, limit: 5, project: { restaurant_id: 1, delivered_at: 1 } }),
    ]);

    const restIds = [...new Set([...active, ...recentDelivered].map((o) => o.restaurant_id))];
    const restMap = restIds.length
      ? new Map((await db.list('restaurants', { id: { $in: restIds } }, { project: { name: 1, image: 1 } })).map((r) => [r.id, r]))
      : new Map();

    const items = active.map((o) => ({
      type: 'active_order',
      orderId: o.id,
      status: o.status,
      etaAt: o.eta_at,
      restaurant: restMap.get(o.restaurant_id)?.name ?? 'Restaurant',
      image: restMap.get(o.restaurant_id)?.image ?? '',
    }));

    if (recentDelivered.length) {
      const reviewed = new Set((await db.list('reviews', { id: { $in: recentDelivered.map((o) => o.id) } }, { project: { _id: 1 } })).map((r) => r.id));
      const unrated = recentDelivered.find((o) => !reviewed.has(o.id));
      if (unrated) {
        items.push({
          type: 'rate_order',
          orderId: unrated.id,
          restaurant: restMap.get(unrated.restaurant_id)?.name ?? 'Restaurant',
          image: restMap.get(unrated.restaurant_id)?.image ?? '',
          deliveredAt: unrated.delivered_at,
        });
      }
    }
    return { items };
  }

  /** Urgent action alerts (Partner Aerobar): late KPT orders, missing FSSAI, high sold-out ratio. */
  async function partnerAerobar(restaurantId) {
    const [r, insights] = await Promise.all([db.one('restaurants', { id: restaurantId }) ?? missing(), partnerInsights(restaurantId)]);
    const alerts = [];
    for (const late of insights.lateAlerts) {
      alerts.push({ type: 'kpt_delay', severity: late.severity, orderId: late.orderId, title: `Order #${late.orderId} is ${late.overMins}m past prep time`, action: 'mark_ready' });
    }
    if (!r.fssai) alerts.push({ type: 'fssai_missing', severity: 'warning', title: 'Add your FSSAI licence number', action: 'edit_profile' });
    if (insights.menuHealth.noPhotoCount >= 3) alerts.push({ type: 'menu_photos', severity: 'info', title: `${insights.menuHealth.noPhotoCount} dishes have no photo`, action: 'open_menu' });
    return { alerts };
  }

  /** COD eligibility guard: checks repeat customer-fault cancellations, high device risk, and max COD limit. */
  async function codEligibility(userId, total, codMax = 2500) {
    if (total > codMax) return { codAllowed: false, codReason: `Cash on delivery is available up to ₹${codMax}.` };
    if (!userId) return { codAllowed: true, codReason: '' };
    const [u, sig] = await Promise.all([
      db.one('users', { id: userId }, { project: { refused: 1 } }),
      db.one('device_signals', { person_key: `customer:${userId}` }, { sort: { at: -1 }, project: { risk: 1, flags: 1 } }),
    ]);
    if ((u?.refused ?? 0) >= 2) return { codAllowed: false, codReason: 'Cash on delivery is paused after repeated cancellations.' };
    if ((sig?.risk ?? 0) >= 60) return { codAllowed: false, codReason: 'Cash on delivery is unavailable on this device right now.' };
    return { codAllowed: true, codReason: '' };
  }

  return { recordSignals, riskList, partnerInsights, forYou, checkDelays, customerAerobar, partnerAerobar, codEligibility };
}
