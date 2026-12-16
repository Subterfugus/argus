/**
 * Safe calculator and unit converter. A small recursive-descent parser — never eval().
 *   evaluate("2^10 + sqrt(16)") → 1028
 *   evaluate("15% of 80") → 12
 *   calculate("5 km to miles") → { value: 3.10686, text: "5 km = 3.107 mi" }
 */

const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  round: (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d,
  floor: Math.floor,
  ceil: Math.ceil,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sind: (x) => Math.sin((x * Math.PI) / 180),
  cosd: (x) => Math.cos((x * Math.PI) / 180),
  tand: (x) => Math.tan((x * Math.PI) / 180),
  log: (x, b) => (b === undefined ? Math.log10(x) : Math.log(x) / Math.log(b)),
  log10: Math.log10,
  log2: Math.log2,
  ln: Math.log,
  exp: Math.exp,
  pow: Math.pow,
  min: Math.min,
  max: Math.max,
  hypot: Math.hypot,
};
const CONSTS: Record<string, number> = { pi: Math.PI, π: Math.PI, e: Math.E, tau: 2 * Math.PI };

type Tok = { t: "num"; v: number } | { t: "id"; v: string } | { t: "op"; v: string };

function tokenize(src: string): Tok[] {
  const s = src
    .replace(/×|·/g, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
    .replace(/\*\*/g, "^")
    .replace(/(\d),(?=\d{3}\b)/g, "$1"); // 1,000,000 → 1000000
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(s.slice(i));
    if (num) {
      out.push({ t: "num", v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = /^[a-zπ_][a-z0-9_]*/i.exec(s.slice(i));
    if (id) {
      out.push({ t: "id", v: id[0].toLowerCase() });
      i += id[0].length;
      continue;
    }
    if ("+-*/^%!(),".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    throw new Error(`Unexpected character "${c}"`);
  }
  return out;
}

function factorial(n: number): number {
  if (n < 0 || !Number.isInteger(n)) throw new Error("Factorial needs a non-negative integer");
  if (n > 170) return Infinity;
  let r = 1;
  for (let k = 2; k <= n; k++) r *= k;
  return r;
}

/** Evaluate an arithmetic expression. Throws Error with a readable message. */
export function evaluate(expr: string): number {
  const pre = expr.replace(/(\d+(?:\.\d+)?)\s*%\s*of\s+/gi, "($1/100)*");
  const toks = tokenize(pre);
  if (toks.length > 500) throw new Error("Expression too long");
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === "op" && peek()!.v === v;
  const isId = (v: string) => peek()?.t === "id" && peek()!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new Error(`Expected "${v}"`);
    p++;
  };
  let depth = 0;

  function expression(): number {
    if (++depth > 100) throw new Error("Expression nested too deeply");
    let v = term();
    while (isOp("+") || isOp("-")) {
      const op = toks[p++].v;
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    depth--;
    return v;
  }
  function term(): number {
    let v = unary();
    for (;;) {
      if (isOp("*") || isOp("/")) {
        const op = toks[p++].v;
        const r = unary();
        v = op === "*" ? v * r : v / r;
      } else if (isId("mod")) {
        p++;
        v = v % unary();
      } else if (peek()?.t === "op" && peek()!.v === "(") {
        v = v * unary(); // implicit: 2(3+4)
      } else break;
    }
    return v;
  }
  function unary(): number {
    if (isOp("-")) {
      p++;
      return -unary();
    }
    if (isOp("+")) {
      p++;
      return unary();
    }
    return power();
  }
  function power(): number {
    const base = postfix();
    if (isOp("^")) {
      p++;
      return base ** unary(); // right-assoc
    }
    return base;
  }
  function postfix(): number {
    let v = primary();
    for (;;) {
      if (isOp("!")) {
        p++;
        v = factorial(v);
      } else if (isOp("%")) {
        p++;
        v = v / 100;
      } else break;
    }
    return v;
  }
  function primary(): number {
    const t = peek();
    if (!t) throw new Error("Unexpected end of expression");
    if (t.t === "num") {
      p++;
      return t.v;
    }
    if (t.t === "op" && t.v === "(") {
      p++;
      const v = expression();
      expect(")");
      return v;
    }
    if (t.t === "id") {
      p++;
      // Object.hasOwn, not `in`: "constructor"/"__proto__" must never resolve to prototype members.
      if (Object.hasOwn(FUNCS, t.v) && isOp("(")) {
        p++;
        const args: number[] = [];
        if (!isOp(")")) {
          args.push(expression());
          while (isOp(",")) {
            p++;
            args.push(expression());
          }
        }
        expect(")");
        return FUNCS[t.v](...args);
      }
      if (Object.hasOwn(CONSTS, t.v)) return CONSTS[t.v];
      throw new Error(`Unknown name "${t.v}"`);
    }
    throw new Error(`Unexpected "${t.v}"`);
  }

  const v = expression();
  if (p < toks.length) throw new Error(`Unexpected "${toks[p].v}"`);
  return v;
}

// ───────────────────────────── units ─────────────────────────────

type Dim = "length" | "mass" | "volume" | "time" | "speed" | "area" | "data" | "energy" | "pressure" | "temperature";
interface Unit {
  dim: Dim;
  f: number; // factor to the dimension's base unit
  sym: string;
}

const U: Record<string, Unit> = {};
function def(dim: Dim, f: number, sym: string, ...names: string[]) {
  for (const n of [sym, ...names]) U[n.toLowerCase()] = { dim, f, sym };
}
// length (m)
def("length", 1e-3, "mm", "millimeter", "millimeters", "millimetre", "millimetres");
def("length", 1e-2, "cm", "centimeter", "centimeters", "centimetre", "centimetres");
def("length", 1, "m", "meter", "meters", "metre", "metres");
def("length", 1000, "km", "kilometer", "kilometers", "kilometre", "kilometres", "kms");
def("length", 0.0254, "in", "inch", "inches", '"');
def("length", 0.3048, "ft", "foot", "feet", "'");
def("length", 0.9144, "yd", "yard", "yards");
def("length", 1609.344, "mi", "mile", "miles");
def("length", 1852, "nmi", "nautical mile", "nautical miles");
// mass (kg)
def("mass", 1e-6, "mg", "milligram", "milligrams");
def("mass", 1e-3, "g", "gram", "grams");
def("mass", 1, "kg", "kilogram", "kilograms", "kilo", "kilos");
def("mass", 1000, "t", "tonne", "tonnes", "metric ton");
def("mass", 0.45359237, "lb", "lbs", "pound", "pounds");
def("mass", 0.028349523125, "oz", "ounce", "ounces");
def("mass", 6.35029318, "st", "stone", "stones");
// volume (L)
def("volume", 1e-3, "ml", "milliliter", "milliliters", "millilitre", "millilitres");
def("volume", 1e-2, "cl", "centiliter", "centilitre");
def("volume", 1, "l", "liter", "liters", "litre", "litres");
def("volume", 1000, "m3", "m³", "cubic meter", "cubic meters");
def("volume", 0.00492892159375, "tsp", "teaspoon", "teaspoons");
def("volume", 0.01478676478125, "tbsp", "tablespoon", "tablespoons");
def("volume", 0.0295735295625, "fl oz", "floz", "fluid ounce", "fluid ounces");
def("volume", 0.2365882365, "cup", "cups");
def("volume", 0.473176473, "pt", "pint", "pints");
def("volume", 0.946352946, "qt", "quart", "quarts");
def("volume", 3.785411784, "gal", "gallon", "gallons");
def("volume", 4.54609, "imp gal", "imperial gallon", "imperial gallons");
// time (s)
def("time", 1e-3, "ms", "millisecond", "milliseconds");
def("time", 1, "s", "sec", "secs", "second", "seconds");
def("time", 60, "min", "mins", "minute", "minutes");
def("time", 3600, "h", "hr", "hrs", "hour", "hours");
def("time", 86400, "day", "days", "d");
def("time", 604800, "week", "weeks", "wk");
def("time", 31557600, "year", "years", "yr", "yrs");
// speed (m/s)
def("speed", 1, "m/s", "mps");
def("speed", 1 / 3.6, "km/h", "kmh", "kph", "kmph");
def("speed", 0.44704, "mph", "mi/h");
def("speed", 0.514444, "kn", "knot", "knots");
def("speed", 0.3048, "ft/s", "fps");
// area (m²)
def("area", 1e-4, "cm²", "cm2", "sq cm");
def("area", 1, "m²", "m2", "sq m", "square meter", "square meters", "square metre", "square metres");
def("area", 1e6, "km²", "km2", "sq km", "square kilometer", "square kilometers");
def("area", 1e4, "ha", "hectare", "hectares");
def("area", 4046.8564224, "acre", "acres", "ac");
def("area", 0.09290304, "ft²", "ft2", "sq ft", "sqft", "square foot", "square feet");
def("area", 0.00064516, "in²", "in2", "sq in", "square inch", "square inches");
def("area", 2589988.110336, "mi²", "mi2", "sq mi", "square mile", "square miles");
// data (bytes)
def("data", 0.125, "bit", "bits");
def("data", 1, "B", "byte", "bytes");
def("data", 1e3, "KB", "kilobyte", "kilobytes");
def("data", 1e6, "MB", "megabyte", "megabytes");
def("data", 1e9, "GB", "gigabyte", "gigabytes");
def("data", 1e12, "TB", "terabyte", "terabytes");
def("data", 1024, "KiB", "kibibyte");
def("data", 1024 ** 2, "MiB", "mebibyte");
def("data", 1024 ** 3, "GiB", "gibibyte");
def("data", 1024 ** 4, "TiB", "tebibyte");
// energy (J)
def("energy", 1, "J", "joule", "joules");
def("energy", 1000, "kJ", "kilojoule", "kilojoules");
def("energy", 4.184, "cal", "calorie", "calories");
def("energy", 4184, "kcal", "kilocalorie", "kilocalories");
def("energy", 3600, "Wh", "watt hour", "watt hours");
def("energy", 3.6e6, "kWh", "kilowatt hour", "kilowatt hours");
// pressure (Pa)
def("pressure", 1, "Pa", "pascal", "pascals");
def("pressure", 1000, "kPa", "kilopascal");
def("pressure", 100, "hPa", "hectopascal", "mbar", "millibar");
def("pressure", 1e5, "bar", "bars");
def("pressure", 6894.757293168, "psi");
def("pressure", 101325, "atm", "atmosphere", "atmospheres");
def("pressure", 133.322387415, "mmHg");
// temperature (special-cased)
def("temperature", 1, "°C", "c", "celsius", "degc", "deg c", "degrees c", "degrees celsius");
def("temperature", 1, "°F", "f", "fahrenheit", "degf", "deg f", "degrees f", "degrees fahrenheit");
def("temperature", 1, "K", "kelvin", "kelvins");

function unitOf(raw: string): Unit | undefined {
  const s = raw.trim().replace(/\s+/g, " ").replace(/\.$/, "");
  const get = (k: string) => (Object.hasOwn(U, k) ? U[k] : undefined);
  return get(s.toLowerCase()) ?? get(s.toLowerCase().replace(/^degrees? /, "").replace(/s$/, ""));
}

function toKelvin(v: number, sym: string): number {
  return sym === "°C" ? v + 273.15 : sym === "°F" ? ((v - 32) * 5) / 9 + 273.15 : v;
}
function fromKelvin(k: number, sym: string): number {
  return sym === "°C" ? k - 273.15 : sym === "°F" ? ((k - 273.15) * 9) / 5 + 32 : k;
}

export function convert(value: number, from: string, to: string): { value: number; from: string; to: string } {
  const a = unitOf(from);
  const b = unitOf(to);
  if (!a) throw new Error(`Unknown unit "${from}"`);
  if (!b) throw new Error(`Unknown unit "${to}"`);
  if (a.dim !== b.dim) throw new Error(`Can't convert ${a.dim} (${a.sym}) to ${b.dim} (${b.sym})`);
  const out = a.dim === "temperature" ? fromKelvin(toKelvin(value, a.sym), b.sym) : (value * a.f) / b.f;
  return { value: out, from: a.sym, to: b.sym };
}

/** Round for display: up to 10 significant digits, no float noise ("0.30000000000000004" → "0.3"). */
export function fmtNumber(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "undefined (not a number)" : n > 0 ? "infinity" : "-infinity";
  if (n !== 0 && (Math.abs(n) >= 1e15 || Math.abs(n) < 1e-6)) return n.toPrecision(8).replace(/\.?0+e/, "e");
  const s = Number(n.toPrecision(10)).toString();
  // thousands separators for the integer part
  const [i, d] = s.split(".");
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d ? `.${d}` : "");
}

/** "5 km to mi", "100 f in c", "(3+4) feet -> m", or plain arithmetic. */
export function calculate(input: string): { value: number; text: string } {
  const s = input.trim();
  if (!s) throw new Error("Empty expression");
  const conv = /^(.*?)\s*([a-zA-Z°µ"'²³/ ]+?)\s+(?:to|in|into|as|->|=>|→)\s+([a-zA-Z°µ²³/ ]+?)\s*\??$/i.exec(s);
  if (conv) {
    const [, numPart, fromU, toU] = conv;
    if (unitOf(fromU) && unitOf(toU)) {
      const v = numPart.trim() ? evaluate(numPart) : 1;
      const r = convert(v, fromU, toU);
      return { value: r.value, text: `${fmtNumber(v)} ${r.from} = ${fmtNumber(r.value)} ${r.to}` };
    }
  }
  const v = evaluate(s.replace(/[=?]\s*$/, ""));
  return { value: v, text: `${s.replace(/[=?]\s*$/, "").trim()} = ${fmtNumber(v)}` };
}
