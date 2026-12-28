// Made-up restaurants to try the app with. Names, licence numbers and phone numbers are not real.
export const AREAS = [['Satellite', 23.0300, 72.5170], ['Vastrapur', 23.0380, 72.5290], ['Prahlad Nagar', 23.0120, 72.5110], ['Bodakdev', 23.0400, 72.5120], ['Shyamal', 23.0130, 72.5280], ['Navrangpura', 23.0360, 72.5610], ['Anand Nagar', 23.0080, 72.5220], ['Thaltej', 23.0500, 72.5070]].map(([name, lat, lng]) => ({ name, lat, lng }));

const size = (...items) => ({ name: 'Size', min: 1, max: 1, items: items.map(([name, price]) => ({ name, price })) });
const extra = (name, max, ...items) => ({ name, min: 0, max, items: items.map(([n, price]) => ({ name: n, price })) });
const HALF = size(['Half', 0], ['Full', 120]), CHEESE = extra('Add on', 3, ['Extra cheese', 40], ['Extra butter', 15], ['Extra gravy', 30]), SPICE = { name: 'How spicy', min: 1, max: 1, items: ['Mild', 'Medium', 'Spicy'].map((name) => ({ name, price: 0 })) };
const PIZZA = [size(['Regular, 7 inch', 0], ['Medium, 10 inch', 150], ['Large, 12 inch', 290]), extra('Toppings', 4, ['Extra cheese', 60], ['Olives', 35], ['Jalapeño', 35], ['Mushroom', 45])];

// [name, about, price, picture, diet, options, bestseller]
const v = 'veg', n = 'nonveg', g = 'egg';
export const RESTAURANTS = [
  { name: 'Rasoi Junction', image: 'paneer', cuisines: ['North Indian', 'Thali'], area: 0, at: [23.0291, 72.5148], two: 450, prep: 22, pack: 15, sold: 1840, rate: [430, 1892], offer: ['RASOI20', '20% off up to ₹80', 'percent', 20, 80, 249], menu: {
    'Must try': [['Paneer butter masala', 'Soft paneer in a tomato and cashew gravy', 240, 'paneer', v, [HALF, CHEESE], 1], ['Rasoi special thali', 'Two sabzi, dal, rice, four rotis, salad and sweet', 280, 'thali', v, [], 1]],
    'Main course': [['Dal tadka', 'Yellow dal with ghee, garlic and red chilli', 170, 'dal', v, [HALF]], ['Chole masala', 'Slow cooked chickpeas, a little tangy', 190, 'chole', v, [HALF]], ['Kadai paneer', 'Paneer with capsicum and pounded spices', 250, 'paneer', v, [HALF, SPICE]]],
    'Breads and rice': [['Butter roti', 'From the tandoor', 22, 'roti', v], ['Veg pulao', 'Basmati rice with vegetables', 180, 'biryaniveg', v]], Drinks: [['Sweet lassi', 'Thick, with dry fruits', 90, 'lassi', v]] } },
  { name: 'Dum Handi Biryani', image: 'biryani', cuisines: ['Biryani', 'North Indian'], area: 1, at: [23.0369, 72.5302], two: 550, prep: 28, pack: 20, sold: 2210, rate: [610, 2623], offer: ['HANDI75', '₹75 off above ₹399', 'flat', 75, 0, 399], menu: {
    Biryani: [['Chicken dum biryani', 'Sealed handi, long rice, raita with it', 290, 'biryani', n, [size(['Serves 1', 0], ['Serves 2', 220], ['Family, serves 4', 640]), SPICE], 1], ['Veg dum biryani', 'Seasonal vegetables and fried onion', 230, 'biryaniveg', v, [size(['Serves 1', 0], ['Serves 2', 180])], 1], ['Egg biryani', 'Two boiled eggs in masala rice', 240, 'biryaniegg', g, [SPICE]]],
    Curries: [['Butter chicken', 'Smoky chicken in a mild gravy', 340, 'butterchicken', n, [HALF]], ['Dal makhani', 'Cooked through the night', 220, 'dal', v]], Sweets: [['Gulab jamun, 2 pieces', 'Warm, in sugar syrup', 70, 'gulab', v]] } },
  { name: 'Dosa Darbar', image: 'dosa', cuisines: ['South Indian', 'Healthy'], veg: 1, area: 4, at: [23.0141, 72.5267], two: 250, prep: 15, pack: 10, sold: 1520, rate: [380, 1710], menu: {
    Dosa: [['Masala dosa', 'Crisp, with potato masala', 120, 'dosa', v, [CHEESE], 1], ['Mysore masala dosa', 'With red garlic chutney', 140, 'dosa', v, [CHEESE]], ['Plain ghee roast', 'Thin and crisp in pure ghee', 130, 'dosa', v]],
    'Idli and more': [['Idli sambar, 3 pieces', 'Soft idli, two chutneys', 80, 'idli', v, [], 1], ['Thatte idli', 'Big and flat, with podi', 90, 'idli', v]], Drinks: [['Filter coffee', 'Strong, in a steel tumbler', 50, 'coffee', v]] } },
  { name: 'Slice & Fire Pizza', image: 'pizza', cuisines: ['Pizza', 'Sandwiches'], area: 2, at: [23.0133, 72.5126], two: 500, prep: 20, pack: 15, sold: 1310, rate: [290, 1189], offer: ['SLICE100', '₹100 off above ₹499', 'flat', 100, 0, 499], menu: {
    Pizza: [['Margherita', 'Tomato, mozzarella and basil', 199, 'pizza', v, PIZZA, 1], ['Farmhouse', 'Onion, capsicum, tomato and mushroom', 269, 'pizza', v, PIZZA, 1], ['Chicken tikka pizza', 'Smoked chicken and onion', 329, 'pizza', n, PIZZA]],
    Sides: [['Garlic bread with cheese', 'Six pieces', 149, 'sandwich', v], ['Masala fries', 'Crisp, with peri peri', 99, 'fries', v]], Desserts: [['Chocolate cake slice', 'Three layers', 120, 'cake', v]] } },
  { name: 'Burger Adda', image: 'burger', cuisines: ['Burgers', 'Rolls'], area: 3, at: [23.0412, 72.5139], two: 300, prep: 15, pack: 10, sold: 1705, rate: [512, 2098], menu: {
    Burgers: [['Aloo tikki burger', 'Crisp tikki, mint mayo', 79, 'burger', v, [extra('Make it better', 3, ['Cheese slice', 20], ['Extra patty', 45], ['Fries on the side', 60])], 1], ['Crispy chicken burger', 'Fried thigh, pickles', 159, 'burger', n, [extra('Make it better', 3, ['Cheese slice', 20], ['Extra patty', 70], ['Fries on the side', 60])], 1], ['Paneer crunch burger', 'Paneer slab, chilli mayo', 139, 'burger', v]],
    Sides: [['Salted fries', 'Thin and crisp', 89, 'fries', v, [size(['Regular', 0], ['Large', 40])]]], Shakes: [['Cold coffee', 'With ice cream', 119, 'lassi', v]] } },
  { name: 'Wok Gully', image: 'noodles', cuisines: ['Chinese', 'Momos'], area: 1, at: [23.0394, 72.5271], two: 350, prep: 18, pack: 10, sold: 1430, rate: [344, 1410], offer: ['WOK15', '15% off up to ₹60', 'percent', 15, 60, 199], menu: {
    Noodles: [['Veg hakka noodles', 'Tossed on a high flame', 150, 'noodles', v, [size(['Half', 0], ['Full', 60]), SPICE], 1], ['Chicken schezwan noodles', 'Hot and garlicky', 200, 'noodles', n, [SPICE]]], Momos: [['Steamed veg momos, 8 pieces', 'With red chutney', 110, 'momos', v, [], 1], ['Chicken momos, 8 pieces', 'Juicy, with ginger', 150, 'momos', n]] } },
  { name: 'Kathiyawadi Tadka', image: 'thali', cuisines: ['Gujarati', 'Rajasthani', 'Thali'], veg: 1, area: 6, at: [23.0093, 72.5236], two: 350, prep: 25, pack: 10, sold: 980, rate: [260, 1196], menu: {
    Thali: [['Kathiyawadi thali', 'Sev tameta, ringan, rotlo, khichdi, chhaas', 220, 'thali', v, [], 1]], Farsan: [['Nylon khaman', 'Soft, with green chilli', 70, 'dhokla', v, [size(['250 g', 0], ['500 g', 65])], 1], ['Dal baati', 'Three baati in ghee', 190, 'dal', v]], Drinks: [['Masala chhaas', 'Cold, with jeera', 35, 'lassi', v]] } },
  { name: 'Chaat Chowk', image: 'chaat', cuisines: ['Street food', 'Gujarati'], veg: 1, area: 0, at: [23.0316, 72.5189], two: 200, prep: 12, pack: 5, sold: 1990, rate: [570, 2508], menu: {
    Chaat: [['Pani puri, 8 pieces', 'Teekha and meetha pani, packed apart', 60, 'chaat', v, [], 1], ['Sev puri', 'Six pieces, loaded', 80, 'chaat', v]], 'Pav and more': [['Butter pav bhaji', 'Two pav, amul butter on top', 140, 'pavbhaji', v, [extra('Add on', 3, ['Extra pav', 20], ['Extra butter', 15], ['Cheese', 40])], 1]] } },
  { name: 'Roll Station', image: 'roll', cuisines: ['Rolls', 'Street food'], area: 5, at: [23.0352, 72.5594], two: 250, prep: 14, pack: 5, sold: 760, rate: [140, 560], menu: { Rolls: [['Paneer tikka roll', 'Smoky paneer, onion, mint', 130, 'roll', v, [extra('Add on', 2, ['Cheese', 30], ['Double filling', 60])], 1], ['Double egg roll', 'Two eggs, flaky paratha', 100, 'roll', g, [], 1], ['Chicken kathi roll', 'Straight from the tawa', 160, 'roll', n]] } },
  { name: 'Meethi Baat Desserts', image: 'icecream', cuisines: ['Sweets', 'Ice cream', 'Cakes'], veg: 1, area: 3, at: [23.0388, 72.5105], two: 200, prep: 10, pack: 10, sold: 640, rate: [120, 552], menu: { 'Ice cream': [['Three scoop sundae', 'Vanilla, strawberry and chocolate', 160, 'icecream', v, [extra('Toppings', 3, ['Hot chocolate', 30], ['Roasted almonds', 35], ['Brownie', 50])], 1]], Sweets: [['Gulab jamun, 4 pieces', 'Warm, in sugar syrup', 110, 'gulab', v]], Cakes: [['Strawberry chocolate cake', 'Half kilo, eggless', 420, 'cake', v]] } },
  { name: 'Green Bowl Kitchen', image: 'salad', cuisines: ['Healthy', 'Sandwiches'], area: 7, at: [23.0486, 72.5088], two: 400, prep: 14, pack: 15, sold: 310, rate: [0, 0], menu: { Bowls: [['Paneer garden salad', 'Greens, tomato, cucumber, lemon dressing', 210, 'salad', v, [], 1]], Sandwiches: [['Grilled veg sandwich', 'Brown bread, three layers', 130, 'sandwich', v, [CHEESE]]], Drinks: [['Cappuccino', 'Fresh ground', 110, 'coffee', v]] } },
];
export const COUPONS = [['WELCOME50', '50% off up to ₹100 on your first order', 'percent', 50, 100, 149, true, 1], ['FREEDEL', 'Free delivery above ₹299', 'delivery', 0, 0, 299, false, 3]];
export const RIDERS = [['9000000101', 'Ravi Solanki', 'GJ01AB1234', 23.0310, 72.5200], ['9000000102', 'Imran Pathan', 'GJ01CD5678', 23.0150, 72.5160]];

/** Puts the sample town into a test database. */
export async function addSample(db) {
  await db.tx(async (t) => {
    await t.run("UPDATE settings SET value = value || jsonb_build_object('areas', $1::jsonb) WHERE key = 'platform'", JSON.stringify(AREAS));
    for (const [i, r] of RESTAURANTS.entries()) {
      const a = AREAS[r.area], { id } = await t.get(`INSERT INTO restaurants (phone, status, name, owner_name, image, cuisines, pure_veg, address, area, lat, lng, fssai, price_for_two, prep_minutes, packing_fee, min_order, open, opens, closes, stars, reviews, sold)
        VALUES ($1,'live',$2,'Sample owner',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,99,true,0,1440,$14,$15,$16) RETURNING id`, `90000002${String(i + 1).padStart(2, '0')}`, r.name, `/photos/dish-${r.image}.webp`, r.cuisines, !!r.veg, `Shop ${i + 3}, Main Road, ${a.name}`, a.name, ...r.at, `100000000000${String(i + 1).padStart(2, '0')}`, r.two, r.prep, r.pack, r.rate[1], r.rate[0], r.sold);
      for (const [s, [name, dishes]] of Object.entries(r.menu).entries()) {
        const { id: sec } = await t.get('INSERT INTO sections (restaurant_id, name, sort) VALUES ($1,$2,$3) RETURNING id', id, name, s);
        for (const [n, [dish, about, price, pic, diet, options = [], star]] of dishes.entries()) await t.run('INSERT INTO dishes (restaurant_id, section_id, name, about, image, diet, price, options, star, sold, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', id, sec, dish, about, `/photos/dish-${pic}.webp`, diet, price, JSON.stringify(options), !!star, star ? 100 : 10, n);
      }
      if (r.offer) await t.run('INSERT INTO coupons (restaurant_id, code, title, type, value, max_discount, min_order) VALUES ($1,$2,$3,$4,$5,$6,$7)', id, ...r.offer);
    }
    for (const c of COUPONS) await t.run('INSERT INTO coupons (code, title, type, value, max_discount, min_order, first_order, per_user) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', ...c);
    for (const [phone, name, plate, lat, lng] of RIDERS) await t.run("INSERT INTO riders (phone, status, name, plate, licence, lat, lng) VALUES ($1,'live',$2,$3,'SAMPLE0000',$4,$5)", phone, name, plate, lat, lng);
  });
}
