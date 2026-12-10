// The marketplace's default category library, attribute definitions and
// specification templates. `services/catalogSeed.service.js` writes them into
// the database idempotently (matched by slug, never duplicated, never
// overwriting what an admin changed). After that the admin dashboard owns them:
// nothing here is read at run time.

/** [group, [subcategories]] — 18 groups. */
const CATEGORIES = [
  ["Electronics & Technology", ["Mobile Phones & Accessories", "Laptops & Computers", "Desktop PCs & Components", "Tablets & E-readers", "TVs & Home Entertainment", "Audio & Headphones", "Cameras & Photography", "Gaming & Consoles", "Smartwatches & Wearables", "Networking & Routers", "Printers & Scanners", "Electronic Accessories"]],
  ["Fashion & Clothing", ["Men's Clothing", "Women's Clothing", "Kids' Clothing", "Baby Clothing", "Traditional & Cultural Wear", "Sportswear", "Underwear & Sleepwear", "Jackets & Coats", "Uniforms & Workwear", "Fashion Accessories"]],
  ["Shoes & Footwear", ["Men's Shoes", "Women's Shoes", "Kids' Shoes", "Sneakers", "Formal Shoes", "Sandals & Slippers", "Boots", "Sports & Running Shoes"]],
  ["Bags, Luggage & Accessories", ["Backpacks", "Handbags", "Travel Bags", "Suitcases", "Wallets", "Belts", "Sunglasses", "Watches", "Jewelry"]],
  ["Home, Furniture & Living", ["Living Room Furniture", "Bedroom Furniture", "Dining Furniture", "Office Furniture", "Home Decor", "Lighting", "Kitchen & Dining", "Bathroom Accessories", "Storage & Organization", "Bedding & Linens", "Curtains & Rugs"]],
  ["Home Appliances", ["Refrigerators & Freezers", "Washing Machines", "Cooking Appliances", "Microwaves & Ovens", "Blenders & Mixers", "Vacuum Cleaners", "Irons", "Air Conditioners", "Fans & Heaters", "Water Dispensers"]],
  ["Beauty & Personal Care", ["Skincare", "Makeup & Cosmetics", "Hair Care", "Hair Styling Tools", "Fragrances & Perfumes", "Body Care", "Men's Grooming", "Bath & Hygiene"]],
  ["Baby, Kids & Toys", ["Baby Essentials", "Baby Feeding", "Baby Care", "Strollers & Car Seats", "Toys & Games", "Educational Toys", "Kids' Accessories", "Children's Furniture"]],
  ["Sports, Fitness & Outdoors", ["Gym Equipment", "Fitness Accessories", "Football & Team Sports", "Cycling", "Camping & Hiking", "Outdoor Equipment", "Sports Clothing", "Swimming Equipment"]],
  ["Automotive & Motorcycles", ["Car Accessories", "Motorcycle Accessories", "Spare Parts", "Tires & Wheels", "Car Electronics", "Vehicle Maintenance", "Oils & Fluids", "Car Care"]],
  ["Food, Groceries & Beverages", ["Fresh Produce", "Packaged Foods", "Snacks & Sweets", "Beverages", "Coffee & Tea", "Dairy & Eggs", "Meat & Seafood", "Bakery Products", "Cooking Ingredients"]],
  ["Books, Stationery & Office Supplies", ["Books", "School Supplies", "Notebooks & Paper", "Writing Instruments", "Office Equipment", "Art & Craft Supplies", "Educational Materials"]],
  ["Tools, Hardware & Construction", ["Hand Tools", "Power Tools", "Building Materials", "Electrical Supplies", "Plumbing Supplies", "Paints & Finishing", "Safety Equipment", "Gardening Tools"]],
  ["Music, Instruments & Entertainment", ["Musical Instruments", "Guitars", "Keyboards & Pianos", "Drums & Percussion", "Studio Equipment", "DJ Equipment", "Music Accessories"]],
  ["Pet Supplies", ["Pet Food", "Pet Accessories", "Grooming Supplies", "Pet Beds", "Toys", "Pet Health Supplies"]],
  ["Gifts, Crafts & Collectibles", ["Gift Items", "Handmade Products", "Art & Paintings", "Collectibles", "Flowers & Decorations", "Souvenirs", "Party Supplies"]],
  ["Garden, Agriculture & Farming", ["Plants & Seeds", "Fertilizers", "Farming Equipment", "Irrigation Supplies", "Garden Furniture", "Agricultural Tools", "Animal Feed"]],
  ["Digital Products & Services", ["Software & Licenses", "Digital Downloads", "E-books", "Gift Cards", "Online Courses", "Digital Subscriptions"]],
];

const COLORS = ["Black", "White", "Grey", "Silver", "Gold", "Red", "Blue", "Navy", "Green", "Yellow", "Orange", "Pink", "Purple", "Brown", "Beige", "Multicolour"];

// Flags: f = filterable, s = searchable, c = comparable, v = can be a variation.
const a = (slug, name, inputType, { options = [], units = [], flags = "", description = "" } = {}) => ({
  slug, name, inputType, options, units, description,
  filterable: flags.includes("f"), searchable: flags.includes("s"), comparable: flags.includes("c"), variation: flags.includes("v"),
});

/** Reusable attribute definitions. */
const ATTRIBUTES = [
  a("brand", "Brand", "TEXT", { flags: "fsc" }),
  a("model", "Model", "TEXT", { flags: "sc" }),
  a("condition", "Condition", "SELECT", { options: ["New", "Used - Like new", "Used - Good", "Used - Fair", "Refurbished"], flags: "fc" }),
  a("color", "Color", "COLOR", { options: COLORS, flags: "fcv" }),
  a("ram", "RAM", "SELECT", { options: ["1 GB", "2 GB", "3 GB", "4 GB", "6 GB", "8 GB", "12 GB", "16 GB", "32 GB", "64 GB"], flags: "fcv" }),
  a("storage", "Storage", "SELECT", { options: ["16 GB", "32 GB", "64 GB", "128 GB", "256 GB", "512 GB", "1 TB", "2 TB", "4 TB"], flags: "fcv" }),
  a("storage-type", "Storage Type", "SELECT", { options: ["SSD", "HDD", "SSD + HDD", "eMMC"], flags: "fc" }),
  a("battery-capacity", "Battery Capacity", "MEASUREMENT", { units: ["mAh", "Wh"], flags: "fc" }),
  a("screen-size", "Screen Size", "MEASUREMENT", { units: ["in"], flags: "fcv" }),
  a("operating-system", "Operating System", "SELECT", { options: ["Android", "iOS", "Windows", "macOS", "Linux", "ChromeOS", "HarmonyOS", "Tizen", "webOS", "Other", "None"], flags: "fc" }),
  a("network", "Network Support", "MULTI_SELECT", { options: ["2G", "3G", "4G", "5G"], flags: "fc" }),
  a("camera", "Camera Specifications", "TEXT", { flags: "c" }),
  a("processor", "Processor", "TEXT", { flags: "fscv" }),
  a("gpu", "GPU", "TEXT", { flags: "fsc" }),
  a("motherboard", "Motherboard", "TEXT", { flags: "c" }),
  a("power-supply", "Power Supply", "MEASUREMENT", { units: ["W"], flags: "c" }),
  a("resolution", "Resolution", "SELECT", { options: ["HD", "Full HD", "4K UHD", "8K"], flags: "fc" }),
  a("display-technology", "Display Technology", "SELECT", { options: ["LED", "LCD", "OLED", "QLED", "Mini-LED"], flags: "fc" }),
  a("smart-tv", "Smart TV", "BOOLEAN", { flags: "fc" }),
  a("connectivity", "Connectivity", "MULTI_SELECT", { options: ["Bluetooth", "Wi-Fi", "HDMI", "USB", "3.5 mm jack", "Ethernet", "NFC", "Optical"], flags: "fc" }),
  a("audio-type", "Type", "SELECT", { options: ["Over-ear headphones", "On-ear headphones", "In-ear earphones", "Wireless earbuds", "Portable speaker", "Home speaker", "Soundbar"], flags: "fc" }),
  a("battery-life", "Battery Life", "MEASUREMENT", { units: ["h"], flags: "fc" }),
  a("audio-technology", "Audio Technology", "TEXT", { flags: "c" }),
  a("microphone", "Microphone", "BOOLEAN", { flags: "fc" }),
  a("gender", "Gender", "SELECT", { options: ["Men", "Women", "Unisex", "Boys", "Girls", "Baby"], flags: "fc" }),
  a("material", "Material", "TEXT", { flags: "fsc" }),
  a("size-system", "Size System", "SELECT", { options: ["International (XS–3XL)", "EU", "US", "UK"], flags: "" }),
  a("clothing-size", "Available Sizes", "MULTI_SELECT", { options: ["XS", "S", "M", "L", "XL", "XXL", "3XL"], flags: "fv" }),
  a("fit", "Fit", "SELECT", { options: ["Slim", "Regular", "Loose", "Oversized"], flags: "fc" }),
  a("pattern", "Pattern", "SELECT", { options: ["Plain", "Striped", "Checked", "Printed", "Floral", "Other"], flags: "f" }),
  a("sleeve-type", "Sleeve Type", "SELECT", { options: ["Sleeveless", "Short sleeve", "Long sleeve", "3/4 sleeve"], flags: "f" }),
  a("shoe-size-system", "Shoe Size System", "SELECT", { options: ["EU", "US", "UK"], flags: "" }),
  a("shoe-size", "Available Sizes", "MULTI_SELECT", { options: ["20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32", "33", "34", "35", "36", "37", "38", "39", "40", "41", "42", "43", "44", "45", "46", "47"], flags: "fv" }),
  a("closure-type", "Closure Type", "SELECT", { options: ["Laces", "Slip-on", "Velcro", "Buckle", "Zip"], flags: "f" }),
  a("sole-material", "Sole Material", "TEXT", { flags: "c" }),
  a("dimensions", "Dimensions", "DIMENSIONS", { units: ["cm", "m"], flags: "cv" }),
  a("weight", "Weight", "MEASUREMENT", { units: ["kg", "g"], flags: "c" }),
  a("pieces", "Number of Pieces", "NUMBER", { flags: "fc" }),
  a("assembly-required", "Assembly Required", "BOOLEAN", { flags: "c" }),
  a("room-type", "Room Type", "SELECT", { options: ["Living room", "Bedroom", "Dining room", "Office", "Kitchen", "Bathroom", "Outdoor"], flags: "f" }),
  a("capacity", "Capacity", "MEASUREMENT", { units: ["L", "kg"], flags: "fcv" }),
  a("refrigerator-type", "Refrigerator Type", "SELECT", { options: ["Single door", "Double door", "Side-by-side", "French door", "Mini fridge", "Chest freezer", "Upright freezer"], flags: "fc" }),
  a("energy-rating", "Energy Rating", "SELECT", { options: ["A+++", "A++", "A+", "A", "B", "C", "D"], flags: "fc" }),
  a("doors", "Number of Doors", "NUMBER", { flags: "fc" }),
  a("loading-type", "Loading Type", "SELECT", { options: ["Front load", "Top load"], flags: "fc" }),
  a("spin-speed", "Spin Speed", "MEASUREMENT", { units: ["rpm"], flags: "c" }),
  a("programs", "Programs", "NUMBER", { flags: "c" }),
  a("skin-type", "Skin Type", "MULTI_SELECT", { options: ["All", "Normal", "Dry", "Oily", "Combination", "Sensitive"], flags: "fc" }),
  a("product-type", "Product Type", "TEXT", { flags: "fs" }),
  a("ingredients", "Ingredients", "TEXTAREA", { flags: "s" }),
  a("volume", "Volume", "MEASUREMENT", { units: ["ml", "L"], flags: "fcv" }),
  a("fragrance", "Fragrance", "TEXT", { flags: "f" }),
  a("expiry-date", "Expiry Date", "DATE"),
  a("part-type", "Part Type", "TEXT", { flags: "fs" }),
  a("vehicle-make", "Compatible Vehicle Manufacturer", "TEXT", { flags: "fs" }),
  a("vehicle-model", "Compatible Vehicle Model", "TEXT", { flags: "fs" }),
  a("model-year", "Model Year", "RANGE", { flags: "c", description: "The first and last model years the part fits." }),
  a("part-number", "Part Number", "TEXT", { flags: "s" }),
  a("weight-volume", "Weight or Volume", "MEASUREMENT", { units: ["g", "kg", "ml", "L"], flags: "fcv" }),
  a("packaging-type", "Packaging Type", "SELECT", { options: ["Bag", "Box", "Bottle", "Can", "Jar", "Pack", "Loose"], flags: "f" }),
  a("storage-requirements", "Storage Requirements", "SELECT", { options: ["Room temperature", "Cool and dry", "Refrigerated", "Frozen"], flags: "" }),
];

// A template names a category (by its path of names) and its own fields:
// [attributeSlug, required]. Children inherit their parents' fields, so
// Electronics holds Brand, Model and Condition once for every device.
const ELECTRONICS = "Electronics & Technology";
const t = (path, fields) => ({ path, fields });
const TEMPLATES = [
  t([ELECTRONICS], [["brand", true], ["model", false], ["condition", true]]),
  t([ELECTRONICS, "Mobile Phones & Accessories"], [["ram", false], ["storage", false], ["battery-capacity", false], ["screen-size", false], ["operating-system", false], ["network", false], ["camera", false], ["color", false]]),
  t([ELECTRONICS, "Laptops & Computers"], [["processor", true], ["ram", true], ["storage-type", false], ["storage", true], ["gpu", false], ["screen-size", true], ["operating-system", false], ["battery-capacity", false], ["color", false]]),
  t([ELECTRONICS, "Desktop PCs & Components"], [["processor", false], ["ram", false], ["storage", false], ["gpu", false], ["motherboard", false], ["power-supply", false], ["operating-system", false]]),
  t([ELECTRONICS, "TVs & Home Entertainment"], [["screen-size", true], ["resolution", true], ["display-technology", false], ["smart-tv", false], ["operating-system", false], ["connectivity", false]]),
  t([ELECTRONICS, "Audio & Headphones"], [["audio-type", true], ["connectivity", false], ["battery-life", false], ["audio-technology", false], ["microphone", false], ["color", false]]),
  t(["Fashion & Clothing"], [["brand", false], ["gender", true], ["material", false], ["size-system", false], ["clothing-size", false], ["color", false], ["fit", false], ["pattern", false], ["sleeve-type", false], ["condition", true]]),
  t(["Shoes & Footwear"], [["brand", false], ["gender", true], ["shoe-size-system", false], ["shoe-size", false], ["material", false], ["closure-type", false], ["sole-material", false], ["color", false], ["condition", true]]),
  ...["Living Room Furniture", "Bedroom Furniture", "Dining Furniture", "Office Furniture"].map((sub) =>
    t(["Home, Furniture & Living", sub], [["material", true], ["color", false], ["dimensions", false], ["weight", false], ["pieces", false], ["assembly-required", false], ["room-type", false], ["condition", true]])),
  t(["Home Appliances", "Refrigerators & Freezers"], [["brand", true], ["capacity", true], ["refrigerator-type", false], ["energy-rating", false], ["doors", false], ["dimensions", false], ["color", false], ["condition", true]]),
  t(["Home Appliances", "Washing Machines"], [["brand", true], ["capacity", true], ["loading-type", false], ["spin-speed", false], ["energy-rating", false], ["programs", false], ["color", false], ["condition", true]]),
  t(["Beauty & Personal Care"], [["brand", false], ["skin-type", false], ["product-type", false], ["ingredients", false], ["volume", false], ["fragrance", false], ["expiry-date", false]]),
  t(["Automotive & Motorcycles", "Spare Parts"], [["part-type", true], ["brand", false], ["vehicle-make", true], ["vehicle-model", false], ["model-year", false], ["part-number", false], ["condition", true]]),
  t(["Food, Groceries & Beverages"], [["product-type", false], ["brand", false], ["weight-volume", true], ["ingredients", false], ["packaging-type", false], ["expiry-date", false], ["storage-requirements", false]]),
];

/**
 * Categories that existed before the library: the products in them move to the
 * library category, and the old one is kept (inactive, pointing at it) for the
 * admin's data-health page. Matched by name, case and spacing ignored. Anything
 * not listed here stays as it is, flagged for review.
 */
const LEGACY_MAP = {
  "smart phones": [ELECTRONICS, "Mobile Phones & Accessories"],
  "smartphones": [ELECTRONICS, "Mobile Phones & Accessories"],
  "phones": [ELECTRONICS, "Mobile Phones & Accessories"],
  "electronics": [ELECTRONICS],
  "laptops": [ELECTRONICS, "Laptops & Computers"],
  "computers": [ELECTRONICS, "Laptops & Computers"],
  "shoes": ["Shoes & Footwear"],
  "footwear": ["Shoes & Footwear"],
  "clothes": ["Fashion & Clothing"],
  "clothing": ["Fashion & Clothing"],
  "fashion": ["Fashion & Clothing"],
  "home": ["Home, Furniture & Living"],
  "furniture": ["Home, Furniture & Living"],
  "beauty": ["Beauty & Personal Care"],
  "groceries": ["Food, Groceries & Beverages"],
  "food": ["Food, Groceries & Beverages"],
  "books": ["Books, Stationery & Office Supplies", "Books"],
};

module.exports = { CATEGORIES, ATTRIBUTES, TEMPLATES, LEGACY_MAP };
