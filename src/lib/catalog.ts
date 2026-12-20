import {
  barcodeFromId,
  cachedOpenFoodFacts,
  isOffId,
  openFoodFactsByBarcode,
  searchOpenFoodFacts,
  type OffOptions,
} from './sources/openfoodfacts';
import { productIdOf } from './quantity';
import type { Category, Product, SourceRef } from './types';

/**
 * The catalog, in two tiers behind one `Product` shape.
 *
 * TIER 1 — this file. Hand-written, and deliberately narrow: the non-grocery things
 * people actually run out for at 8pm. Chargers, cables, batteries, bulbs, medicine,
 * nappies, cards, wrapping paper, tape, poster board, propane, charcoal, jumper cables,
 * umbrellas. There is no free open database of these; every entry here is written by us
 * and is therefore 'reported' — real products and real-ish list prices, not a live feed
 * and not per-store.
 *
 * TIER 2 — Open Food Facts, fetched on demand (`./sources/openfoodfacts`). Real brands,
 * real pack sizes, real barcodes and real photographs, for groceries only.
 *
 * `keywords` is the important field in tier 1 — it is what a stressed person actually
 * types or says out loud, including the wrong word for the thing.
 *
 * Callers should not care which tier answered: `getProduct` / `resolveProduct` /
 * `findGroceries` return the same shape, and every record carries a `source` that says
 * where it came from.
 */

/** Stamped on every hand-written entry below. */
export const CATALOG_SOURCE: SourceRef = {
  id: 'catalog',
  label: 'Arrow catalog',
  provenance: 'reported',
};

/**
 * The entries are written without a `source` and get one applied in one place, so no
 * new product can be added without provenance by forgetting a field.
 */
type CatalogEntry = Omit<Product, 'source'>;

const CURATED: CatalogEntry[] = [
  // --- electronics accessories -------------------------------------------------
  {
    id: 'usbc-cable-6ft',
    name: 'USB-C to USB-C Cable, 6 ft',
    brand: 'Anker',
    category: 'electronics-accessories',
    emoji: '🔌',
    msrpCents: 1699,
    size: '6 ft',
    urgent: true,
    keywords: ['usb c cable', 'usbc', 'type c', 'android charger', 'charging cable', 'charger cord', 'phone cable', 'c to c'],
  },
  {
    id: 'lightning-cable-6ft',
    name: 'Lightning to USB-C Cable, 6 ft',
    brand: 'Apple',
    category: 'electronics-accessories',
    emoji: '🔌',
    msrpCents: 1899,
    size: '6 ft',
    urgent: true,
    keywords: ['lightning cable', 'iphone charger', 'iphone cable', 'apple charger', 'old iphone cord', 'charger'],
  },
  {
    id: 'wall-charger-30w',
    name: '30W USB-C Wall Charger',
    brand: 'Anker',
    category: 'electronics-accessories',
    emoji: '🔋',
    msrpCents: 2299,
    urgent: true,
    keywords: ['wall charger', 'power brick', 'charging block', 'adapter', 'plug', 'fast charger', 'charger cube'],
  },
  {
    id: 'powerbank-10k',
    name: '10,000 mAh Power Bank',
    brand: 'Anker',
    category: 'electronics-accessories',
    emoji: '🔋',
    msrpCents: 3499,
    urgent: true,
    // 'juice pack' is real slang for one of these, and it used to live here — but with a
    // grocery tier in the catalog, "juice" has to mean juice.
    keywords: ['power bank', 'battery pack', 'portable charger', 'external battery'],
  },
  {
    id: 'hdmi-cable-6ft',
    name: 'HDMI 2.1 Cable, 6 ft',
    brand: 'Belkin',
    category: 'electronics-accessories',
    emoji: '📺',
    msrpCents: 2499,
    size: '6 ft',
    urgent: true,
    keywords: ['hdmi', 'hdmi cord', 'tv cable', 'monitor cable', 'hookup cable', 'hdmi 2.1', '4k cable'],
  },
  {
    id: 'usbc-hub',
    name: '7-in-1 USB-C Hub',
    brand: 'Anker',
    category: 'electronics-accessories',
    emoji: '🔗',
    msrpCents: 4999,
    keywords: ['usb hub', 'dongle', 'adapter hub', 'laptop dongle', 'usb c hub', 'port expander'],
  },
  {
    id: 'hdmi-adapter-usbc',
    name: 'USB-C to HDMI Adapter',
    brand: 'Belkin',
    category: 'electronics-accessories',
    emoji: '🔀',
    msrpCents: 2999,
    urgent: true,
    keywords: ['usb c to hdmi', 'laptop to tv', 'display adapter', 'presentation dongle', 'macbook hdmi'],
  },
  {
    id: 'airtag-1pk',
    name: 'AirTag, 1-Pack',
    brand: 'Apple',
    category: 'electronics-accessories',
    emoji: '🏷️',
    msrpCents: 2900,
    keywords: ['airtag', 'tracker', 'luggage tracker', 'tile', 'find my tag', 'key finder'],
  },
  {
    id: 'sd-card-128',
    name: '128GB microSD Card',
    brand: 'SanDisk',
    category: 'electronics-accessories',
    emoji: '💾',
    msrpCents: 1999,
    keywords: ['sd card', 'micro sd', 'memory card', 'camera card', 'storage card'],
  },
  {
    id: 'screen-protector',
    name: 'Tempered Glass Screen Protector',
    brand: 'ZAGG',
    category: 'electronics-accessories',
    emoji: '📱',
    msrpCents: 2499,
    urgent: true,
    keywords: ['screen protector', 'tempered glass', 'phone glass', 'cracked screen cover'],
  },
  {
    id: 'earbuds-airpods',
    name: 'AirPods Pro 2',
    brand: 'Apple',
    category: 'electronics',
    emoji: '🎧',
    msrpCents: 24900,
    urgent: true,
    keywords: ['airpods', 'earbuds', 'wireless earbuds', 'headphones', 'airpod pro', 'ear buds'],
  },
  {
    id: 'headphones-onear',
    name: 'Wireless Over-Ear Headphones',
    brand: 'Sony',
    category: 'electronics',
    emoji: '🎧',
    msrpCents: 34900,
    keywords: ['headphones', 'over ear', 'noise cancelling', 'sony xm', 'big headphones'],
  },
  {
    id: 'firetv-stick',
    name: 'Streaming Stick 4K',
    brand: 'Roku',
    category: 'electronics',
    emoji: '📡',
    msrpCents: 4999,
    keywords: ['roku', 'fire stick', 'streaming stick', 'chromecast', 'smart tv stick'],
  },
  {
    id: 'gift-card-visa',
    name: '$50 Prepaid Visa Gift Card',
    brand: 'Visa',
    category: 'party',
    emoji: '💳',
    msrpCents: 5000,
    urgent: true,
    keywords: ['gift card', 'visa gift card', 'prepaid card', 'last minute gift', 'gift'],
  },

  // --- batteries / household ---------------------------------------------------
  {
    id: 'batteries-aa-8',
    name: 'AA Batteries, 8-Pack',
    brand: 'Duracell',
    category: 'household',
    emoji: '🔋',
    msrpCents: 999,
    size: '8 ct',
    urgent: true,
    keywords: ['aa batteries', 'double a', 'batteries', 'aa', 'duracell'],
  },
  {
    id: 'batteries-aaa-8',
    name: 'AAA Batteries, 8-Pack',
    brand: 'Energizer',
    category: 'household',
    emoji: '🔋',
    msrpCents: 1049,
    size: '8 ct',
    urgent: true,
    keywords: ['aaa batteries', 'triple a', 'remote batteries', 'aaa'],
  },
  {
    id: 'batteries-9v',
    name: '9V Battery, 2-Pack',
    brand: 'Duracell',
    category: 'household',
    emoji: '🔋',
    msrpCents: 1199,
    size: '2 ct',
    urgent: true,
    keywords: ['9v', 'nine volt', 'smoke detector battery', 'square battery', 'chirping smoke alarm'],
  },
  {
    id: 'lightbulb-led-4',
    name: 'LED Bulb A19 Soft White, 4-Pack',
    brand: 'GE',
    category: 'household',
    emoji: '💡',
    msrpCents: 1299,
    size: '4 ct',
    urgent: true,
    keywords: ['light bulb', 'lightbulb', 'led bulb', 'a19', 'bulb'],
  },
  {
    id: 'extension-cord-15',
    name: '15 ft Extension Cord',
    brand: 'GE',
    category: 'household',
    emoji: '🔌',
    msrpCents: 1499,
    size: '15 ft',
    keywords: ['extension cord', 'power cord', 'long cord', 'outlet extender'],
  },
  {
    id: 'power-strip',
    name: '6-Outlet Surge Protector',
    brand: 'Belkin',
    category: 'household',
    emoji: '🔌',
    msrpCents: 1999,
    keywords: ['power strip', 'surge protector', 'outlet strip', 'multi plug'],
  },
  {
    id: 'foil-heavy',
    name: 'Heavy Duty Aluminum Foil, 50 sq ft',
    brand: 'Reynolds',
    category: 'paper',
    emoji: '🧻',
    msrpCents: 649,
    size: '50 sq ft',
    urgent: true,
    keywords: ['aluminum foil', 'tin foil', 'foil', 'reynolds wrap'],
  },
  {
    id: 'paper-towels-6',
    name: 'Paper Towels, 6 Rolls',
    brand: 'Bounty',
    category: 'paper',
    emoji: '🧻',
    msrpCents: 1299,
    size: '6 rolls',
    keywords: ['paper towels', 'bounty', 'towels', 'kitchen roll'],
  },
  {
    id: 'toilet-paper-12',
    name: 'Toilet Paper, 12 Mega Rolls',
    brand: 'Charmin',
    category: 'paper',
    emoji: '🧻',
    msrpCents: 1899,
    size: '12 rolls',
    urgent: true,
    keywords: ['toilet paper', 'tp', 'bath tissue', 'charmin'],
  },
  {
    id: 'trash-bags-45',
    name: 'Tall Kitchen Trash Bags, 45 ct',
    brand: 'Glad',
    category: 'cleaning',
    emoji: '🗑️',
    msrpCents: 1449,
    size: '45 ct',
    keywords: ['trash bags', 'garbage bags', 'bin bags', 'kitchen bags'],
  },
  {
    id: 'ziploc-gallon',
    name: 'Gallon Storage Bags, 40 ct',
    brand: 'Ziploc',
    category: 'paper',
    emoji: '🥡',
    msrpCents: 799,
    size: '40 ct',
    keywords: ['ziploc', 'freezer bags', 'storage bags', 'gallon bags', 'plastic bags'],
  },

  // --- party / cards -----------------------------------------------------------
  {
    id: 'birthday-card',
    name: 'Birthday Card',
    brand: 'Hallmark',
    category: 'party',
    emoji: '💌',
    msrpCents: 599,
    urgent: true,
    keywords: ['birthday card', 'card', 'greeting card', 'hallmark', 'bday card'],
  },
  {
    id: 'gift-bag-large',
    name: 'Large Gift Bag with Tissue',
    brand: 'Hallmark',
    category: 'party',
    emoji: '🎁',
    msrpCents: 699,
    urgent: true,
    keywords: ['gift bag', 'present bag', 'gift wrap bag', 'bag for a gift'],
  },
  {
    id: 'wrapping-paper',
    name: 'Wrapping Paper Roll',
    brand: 'Hallmark',
    category: 'party',
    emoji: '🎀',
    msrpCents: 549,
    urgent: true,
    keywords: ['wrapping paper', 'gift wrap', 'wrap', 'present paper'],
  },
  {
    id: 'birthday-candles',
    name: 'Birthday Candles, 24 ct',
    brand: 'Wilton',
    category: 'party',
    emoji: '🕯️',
    msrpCents: 349,
    size: '24 ct',
    urgent: true,
    keywords: ['birthday candles', 'candles', 'cake candles', 'number candle'],
  },
  {
    id: 'balloons-helium-12',
    name: 'Latex Balloons, 12 ct',
    brand: 'Party Creations',
    category: 'party',
    emoji: '🎈',
    msrpCents: 499,
    size: '12 ct',
    keywords: ['balloons', 'party balloons', 'helium balloons'],
  },
  {
    id: 'paper-plates-50',
    name: 'Paper Plates, 50 ct',
    brand: 'Dixie',
    category: 'party',
    emoji: '🍽️',
    msrpCents: 899,
    size: '50 ct',
    keywords: ['paper plates', 'plates', 'disposable plates', 'dixie'],
  },
  {
    id: 'solo-cups-50',
    name: 'Party Cups 18 oz, 50 ct',
    brand: 'Solo',
    category: 'party',
    emoji: '🥤',
    msrpCents: 899,
    size: '50 ct',
    urgent: true,
    keywords: ['solo cups', 'red cups', 'party cups', 'plastic cups'],
  },
  {
    id: 'ice-10lb',
    name: 'Bagged Ice, 10 lb',
    brand: 'Store Brand',
    category: 'dairy-frozen',
    emoji: '🧊',
    msrpCents: 449,
    size: '10 lb',
    urgent: true,
    keywords: ['ice', 'bag of ice', 'bagged ice', 'ice bag', 'cooler ice'],
  },

  // --- health / pharmacy -------------------------------------------------------
  {
    id: 'ibuprofen-200',
    name: 'Ibuprofen 200mg, 100 ct',
    brand: 'Advil',
    category: 'health',
    emoji: '💊',
    msrpCents: 1199,
    size: '100 ct',
    urgent: true,
    keywords: ['ibuprofen', 'advil', 'motrin', 'pain reliever', 'headache medicine', 'painkiller'],
  },
  {
    id: 'acetaminophen-500',
    name: 'Acetaminophen 500mg, 100 ct',
    brand: 'Tylenol',
    category: 'health',
    emoji: '💊',
    msrpCents: 1299,
    size: '100 ct',
    urgent: true,
    keywords: ['tylenol', 'acetaminophen', 'fever reducer', 'paracetamol', 'pain reliever'],
  },
  {
    id: 'bandages-60',
    name: 'Adhesive Bandages, 60 ct',
    brand: 'Band-Aid',
    category: 'health',
    emoji: '🩹',
    msrpCents: 699,
    size: '60 ct',
    urgent: true,
    keywords: ['band aid', 'bandaids', 'bandages', 'plasters', 'first aid'],
  },
  {
    id: 'thermometer-digital',
    name: 'Digital Thermometer',
    brand: 'Vicks',
    category: 'health',
    emoji: '🌡️',
    msrpCents: 1499,
    urgent: true,
    keywords: ['thermometer', 'temperature', 'fever thermometer'],
  },
  {
    id: 'pedialyte',
    name: 'Electrolyte Solution, 1 L',
    brand: 'Pedialyte',
    category: 'health',
    emoji: '🥤',
    msrpCents: 749,
    size: '1 L',
    urgent: true,
    keywords: ['pedialyte', 'electrolytes', 'hydration', 'hangover', 'liquid iv'],
  },
  {
    id: 'cough-syrup',
    name: 'Nighttime Cold & Flu, 12 oz',
    brand: 'NyQuil',
    category: 'health',
    emoji: '🧪',
    msrpCents: 1399,
    size: '12 oz',
    urgent: true,
    keywords: ['nyquil', 'cough syrup', 'cold medicine', 'flu medicine', 'dayquil'],
  },
  {
    id: 'contact-solution',
    name: 'Contact Lens Solution, 12 oz',
    brand: 'Opti-Free',
    category: 'personal-care',
    emoji: '👁️',
    msrpCents: 1099,
    size: '12 oz',
    urgent: true,
    keywords: ['contact solution', 'lens solution', 'saline', 'contact lens fluid'],
  },
  {
    id: 'toothbrush-2pk',
    name: 'Toothbrush, 2-Pack',
    brand: 'Oral-B',
    category: 'personal-care',
    emoji: '🪥',
    msrpCents: 799,
    size: '2 ct',
    urgent: true,
    keywords: ['toothbrush', 'tooth brush', 'oral b'],
  },
  {
    id: 'deodorant',
    name: 'Antiperspirant Deodorant',
    brand: 'Degree',
    category: 'personal-care',
    emoji: '🧴',
    msrpCents: 699,
    urgent: true,
    keywords: ['deodorant', 'antiperspirant', 'body spray'],
  },
  {
    id: 'sunscreen-spf50',
    name: 'Sunscreen SPF 50, 6 oz',
    brand: 'Neutrogena',
    category: 'personal-care',
    emoji: '🧴',
    msrpCents: 1299,
    size: '6 oz',
    urgent: true,
    keywords: ['sunscreen', 'spf', 'sunblock', 'sun cream'],
  },

  // --- baby / pet --------------------------------------------------------------
  {
    id: 'diapers-size4',
    name: 'Diapers Size 4, 92 ct',
    brand: 'Pampers',
    category: 'baby',
    emoji: '🍼',
    msrpCents: 3499,
    size: '92 ct',
    urgent: true,
    keywords: ['diapers', 'pampers', 'huggies', 'nappies', 'size 4 diapers'],
  },
  {
    id: 'baby-wipes-576',
    name: 'Baby Wipes, 576 ct',
    brand: 'Huggies',
    category: 'baby',
    emoji: '🧻',
    msrpCents: 2299,
    size: '576 ct',
    urgent: true,
    keywords: ['baby wipes', 'wipes', 'huggies wipes'],
  },
  {
    id: 'formula-infant',
    name: 'Infant Formula, 20.6 oz',
    brand: 'Similac',
    category: 'baby',
    emoji: '🍼',
    msrpCents: 3999,
    size: '20.6 oz',
    urgent: true,
    keywords: ['formula', 'baby formula', 'similac', 'enfamil', 'infant formula'],
  },
  {
    id: 'dog-food-15lb',
    name: 'Dry Dog Food, 15 lb',
    brand: "Purina",
    category: 'pet',
    emoji: '🐕',
    msrpCents: 2499,
    size: '15 lb',
    keywords: ['dog food', 'kibble', 'purina', 'puppy food'],
  },
  {
    id: 'cat-litter-20lb',
    name: 'Clumping Cat Litter, 20 lb',
    brand: 'Tidy Cats',
    category: 'pet',
    emoji: '🐈',
    msrpCents: 1699,
    size: '20 lb',
    keywords: ['cat litter', 'litter', 'kitty litter'],
  },

  // --- office / school ---------------------------------------------------------
  {
    id: 'printer-paper-500',
    name: 'Printer Paper, 500 sheets',
    brand: 'HP',
    category: 'office',
    emoji: '📄',
    msrpCents: 899,
    size: '500 sheets',
    urgent: true,
    keywords: ['printer paper', 'copy paper', 'a4', 'letter paper', 'paper ream'],
  },
  {
    id: 'poster-board',
    name: 'Poster Board, White',
    brand: 'Elmer’s',
    category: 'office',
    emoji: '🪧',
    msrpCents: 299,
    urgent: true,
    keywords: ['poster board', 'posterboard', 'foam board', 'science fair board', 'display board'],
  },
  {
    id: 'sharpies-4',
    name: 'Permanent Markers, 4-Pack',
    brand: 'Sharpie',
    category: 'office',
    emoji: '🖊️',
    msrpCents: 649,
    size: '4 ct',
    keywords: ['sharpie', 'markers', 'permanent marker'],
  },
  {
    id: 'tape-clear',
    name: 'Clear Tape, 3-Pack',
    brand: 'Scotch',
    category: 'office',
    emoji: '📎',
    msrpCents: 799,
    size: '3 ct',
    urgent: true,
    keywords: ['tape', 'scotch tape', 'clear tape', 'sellotape'],
  },
  {
    id: 'batteries-charger',
    name: 'AA/AAA Battery Charger',
    brand: 'Energizer',
    category: 'household',
    emoji: '🔌',
    msrpCents: 2199,
    keywords: ['battery charger', 'rechargeable batteries'],
  },

  // --- hardware / auto ---------------------------------------------------------
  {
    id: 'duct-tape',
    name: 'Duct Tape, 1.88 in x 60 yd',
    brand: 'Duck',
    category: 'hardware',
    emoji: '🩶',
    msrpCents: 999,
    size: '1.88 in x 60 yd',
    urgent: true,
    keywords: ['duct tape', 'duck tape', 'gaffer tape'],
  },
  {
    id: 'furnace-filter-20',
    name: 'Air Filter 20x25x1',
    brand: 'Filtrete',
    category: 'hardware',
    emoji: '🌀',
    msrpCents: 1999,
    size: '20x25x1',
    keywords: ['air filter', 'furnace filter', 'hvac filter', 'ac filter'],
  },
  {
    id: 'propane-tank',
    name: 'Propane Tank Exchange, 20 lb',
    brand: 'Blue Rhino',
    category: 'garden',
    emoji: '🔥',
    msrpCents: 2999,
    size: '20 lb',
    urgent: true,
    keywords: ['propane', 'propane tank', 'grill tank', 'gas tank', 'bbq gas'],
  },
  {
    id: 'charcoal-16lb',
    name: 'Charcoal Briquets, 16 lb',
    brand: 'Kingsford',
    category: 'garden',
    emoji: '🪵',
    msrpCents: 1499,
    size: '16 lb',
    urgent: true,
    keywords: ['charcoal', 'briquets', 'bbq coals', 'kingsford'],
  },
  {
    id: 'wiper-blades-22',
    name: 'Windshield Wiper Blade, 22 in',
    brand: 'Rain-X',
    category: 'auto',
    emoji: '🚗',
    msrpCents: 1699,
    size: '22 in',
    keywords: ['wiper blades', 'windshield wipers', 'wipers'],
  },
  {
    id: 'jumper-cables',
    name: 'Jumper Cables, 12 ft',
    brand: 'Everstart',
    category: 'auto',
    emoji: '🚗',
    msrpCents: 2299,
    size: '12 ft',
    urgent: true,
    keywords: ['jumper cables', 'jump leads', 'booster cables', 'dead battery'],
  },
  {
    id: 'umbrella-compact',
    name: 'Compact Umbrella',
    brand: 'Totes',
    category: 'apparel',
    emoji: '☂️',
    msrpCents: 1699,
    urgent: true,
    keywords: ['umbrella', 'rain umbrella', 'brolly'],
  },
  {
    id: 'socks-white-6',
    name: 'Crew Socks, 6-Pack',
    brand: 'Hanes',
    category: 'apparel',
    emoji: '🧦',
    msrpCents: 1299,
    size: '6 pairs',
    urgent: true,
    keywords: ['socks', 'white socks', 'crew socks'],
  },
  {
    id: 'tshirt-white',
    name: 'Crewneck T-Shirt, White',
    brand: 'Goodfellow',
    category: 'apparel',
    emoji: '👕',
    msrpCents: 899,
    urgent: true,
    keywords: ['white shirt', 't shirt', 'plain tee', 'undershirt'],
  },

  // --- grocery -----------------------------------------------------------------
  {
    id: 'milk-gallon',
    name: 'Whole Milk, 1 Gallon',
    brand: 'Store Brand',
    category: 'dairy-frozen',
    emoji: '🥛',
    msrpCents: 449,
    size: '1 gal',
    urgent: true,
    keywords: ['milk', 'gallon of milk', 'whole milk'],
  },
  {
    id: 'eggs-dozen',
    name: 'Large Eggs, 12 ct',
    brand: 'Store Brand',
    category: 'dairy-frozen',
    emoji: '🥚',
    msrpCents: 399,
    size: '12 ct',
    urgent: true,
    keywords: ['eggs', 'dozen eggs', 'large eggs'],
  },
  {
    id: 'bread-white',
    name: 'Sandwich Bread',
    brand: "Nature’s Own",
    category: 'dry-goods',
    emoji: '🍞',
    msrpCents: 349,
    keywords: ['bread', 'loaf', 'sandwich bread'],
  },
  {
    id: 'icecream-pint',
    name: 'Ice Cream, 1 Pint',
    brand: "Ben & Jerry’s",
    category: 'dairy-frozen',
    emoji: '🍨',
    msrpCents: 549,
    size: '1 pt',
    urgent: true,
    keywords: ['ice cream', 'pint', 'ben and jerrys', 'dessert'],
  },
  {
    id: 'chips-party',
    name: 'Tortilla Chips, Party Size',
    brand: 'Tostitos',
    category: 'snacks',
    emoji: '🌮',
    msrpCents: 549,
    urgent: true,
    keywords: ['chips', 'tortilla chips', 'tostitos', 'party chips'],
  },
  {
    id: 'salsa-jar',
    name: 'Chunky Salsa, 24 oz',
    brand: 'Tostitos',
    category: 'dry-goods',
    emoji: '🥫',
    msrpCents: 449,
    size: '24 oz',
    keywords: ['salsa', 'dip', 'chunky salsa'],
  },
  {
    id: 'soda-12pk',
    name: 'Cola, 12-Pack Cans',
    brand: 'Coca-Cola',
    category: 'beverages',
    emoji: '🥤',
    msrpCents: 899,
    size: '12 cans',
    urgent: true,
    keywords: ['coke', 'soda', 'cola', 'pop', '12 pack'],
  },
  {
    id: 'water-24pk',
    name: 'Bottled Water, 24-Pack',
    brand: 'Store Brand',
    category: 'beverages',
    emoji: '💧',
    msrpCents: 599,
    size: '24 bottles',
    urgent: true,
    keywords: ['water', 'bottled water', 'case of water', 'water bottles'],
  },
  {
    id: 'coffee-ground',
    name: 'Ground Coffee, 12 oz',
    brand: 'Starbucks',
    category: 'dry-goods',
    emoji: '☕',
    msrpCents: 1099,
    size: '12 oz',
    keywords: ['coffee', 'ground coffee', 'beans'],
  },
];


/** The hand-written tier, with provenance applied to every entry exactly once. */
export const PRODUCTS: Product[] = CURATED.map((entry) => ({ ...entry, source: CATALOG_SOURCE }));

export const PRODUCTS_BY_ID = new Map(PRODUCTS.map((p) => [p.id, p]));

// ---------------------------------------------------------------------------
// Tier 2 — groceries, resolved on demand from Open Food Facts.
// ---------------------------------------------------------------------------

/**
 * The categories Open Food Facts can actually answer for. Everything else — chargers,
 * bulbs, tape, propane — only ever exists in tier 1, and asking OFF for it is a wasted
 * round trip.
 */
const GROCERY_CATEGORIES: Category[] = [
  'snacks', 'beverages', 'dry-goods', 'dairy-frozen', 'baby', 'pet',
];

export const isGroceryCategory = (category: Category): boolean =>
  GROCERY_CATEGORIES.includes(category);

/** True for anything that came from outside this file. */
export const isRemoteProduct = (product: Product): boolean => isOffId(product.id);

/**
 * Remote products this process has already resolved, so that a product the user picked
 * out of a clarify list is still resolvable by id on the next request without another
 * network call. This is a cache, not a store: if it is cold, `resolveProduct` re-fetches
 * by the barcode carried inside the id, so nothing is permanently lost by a restart.
 */
const REMOTE = new Map<string, Product>();
const REMOTE_MAX = 512;

export function rememberProduct(product: Product): void {
  if (PRODUCTS_BY_ID.has(product.id)) return;
  if (REMOTE.size >= REMOTE_MAX) {
    const oldest = REMOTE.keys().next();
    if (!oldest.done) REMOTE.delete(oldest.value);
  }
  REMOTE.set(product.id, product);
}

/**
 * Synchronous resolve. Answers for the curated catalog always, and for a remote product
 * this process has already seen. Callers that might be handed a cold `off:` id should
 * use `resolveProduct`.
 *
 * Accepts a LINE REF as well as a bare id ("3xice-10lb" resolves the ice). The count is
 * a property of somebody's request, not of the product, so it is dropped here — but it
 * travels on the id through the clarify list and the re-rank, and every one of those
 * paths ends at this function. Looking past the prefix in one place is what keeps the
 * count from having to be threaded through code that does not care about it.
 */
export function getProduct(id: string): Product | undefined {
  const productId = productIdOf(id);
  return PRODUCTS_BY_ID.get(productId) ?? REMOTE.get(productId);
}

/** Resolve by id — or by line ref — across both tiers, re-fetching a cold grocery id by its barcode. */
export async function resolveProduct(
  id: string,
  opts: Pick<OffOptions, 'timeoutMs'> = {},
): Promise<Product | undefined> {
  const known = getProduct(id);
  if (known) return known;

  const barcode = barcodeFromId(productIdOf(id));
  if (!barcode) return undefined;

  const fetched = await openFoodFactsByBarcode(barcode, opts);
  if (fetched) rememberProduct(fetched);
  return fetched ?? undefined;
}

/** Same, in one round of parallel fetches. Order and misses are preserved by dropping. */
export async function resolveProducts(
  ids: string[],
  opts: Pick<OffOptions, 'timeoutMs'> = {},
): Promise<Product[]> {
  const resolved = await Promise.all(ids.map((id) => resolveProduct(id, opts)));
  return resolved.filter((p): p is Product => Boolean(p));
}

/**
 * Real grocery products for a term. Fails soft: a timeout, a throttle or an outage at
 * Open Food Facts returns an empty list, never an error and never a stall.
 */
export async function findGroceries(term: string, opts: OffOptions = {}): Promise<Product[]> {
  const found = await searchOpenFoodFacts(term, opts);
  for (const product of found) rememberProduct(product);
  return found;
}

/** Grocery hits already in memory for this term. No network, no promise, no waiting. */
export function cachedGroceries(term: string): Product[] {
  const found = cachedOpenFoodFacts(term);
  if (!found) return [];
  for (const product of found) rememberProduct(product);
  return found;
}

/**
 * Where a product's price came from. The curated tier's prices are hand-written list
 * prices ('reported'); a grocery record from OFF is real but its price is modelled, so
 * it carries its own 'estimated' ref. Render this, never the bare number.
 */
export const priceSource = (product: Product): SourceRef => product.msrpSource ?? product.source;

/**
 * Same rule for the pack size. A size Open Food Facts published is as real as the record
 * it arrived on; a size written in this file is the catalog's word and nothing more. Both
 * are re-exported from `lib/quantity`, which is where the parsing lives.
 */
export { sizeSource } from './quantity';
