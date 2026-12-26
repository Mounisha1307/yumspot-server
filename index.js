
import http from "node:http";
import { pathToFileURL } from "node:url";
import { GoogleGenAI } from "@google/genai";
import { MongoClient } from "mongodb";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const PORT = process.env.PORT || 5000;

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const RESTAURANT_API = "https://indiarestros.com/api/v1/restaurants";

const SUPPORTED_LANGUAGES = [
  "English",
  "Telugu",
  "Tamil",
  "Hindi",
  "Malayalam",
  "Kannada"
];

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const cache = new Map();

// MongoDB connection
if (!process.env.MONGODB_URI) {
  throw new Error("MONGODB_URI is missing.");
}

if (!process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET is missing.");
}

const mongoClient = new MongoClient(process.env.MONGODB_URI);
let usersCollection;

async function connectDB() {
  await mongoClient.connect();

  const database = mongoClient.db("yumspot");
  usersCollection = database.collection("users");

  await usersCollection.createIndex(
    { email: 1 },
    { unique: true }
  );

  console.log("MongoDB connected successfully!");
}

// Read JSON request body
async function readBody(req) {
  let body = "";

  for await (const chunk of req) {
    body += chunk.toString();

    if (body.length > 20000) {
      throw new ApiError(413, "Message is too large.");
    }
  }

  try {
    return JSON.parse(body || "{}");
  } catch {
    throw new ApiError(400, "Invalid JSON body.");
  }
}

async function getJSON(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30000),
    headers: {
      "User-Agent": "YumSpot/1.0 (student restaurant finder)",
      "Accept": "application/json"
    }
  });

  if (!response.ok) {
    throw new ApiError(
      502,
      `Data service error (${response.status}). Please try again.`
    );
  }

  return response.json();
}

// User Signup
async function signup(name, email, password) {
  const normalizedEmail = email.trim().toLowerCase();

  if (!name || !normalizedEmail || !password) {
    throw new ApiError(400, "Please fill all fields.");
  }

  if (name.trim().length > 60) {
    throw new ApiError(400, "Name is too long.");
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new ApiError(400, "Enter a valid email address.");
  }

  if (password.length < 8 || password.length > 128) {
    throw new ApiError(
      400,
      "Password must contain 8 to 128 characters."
    );
  }

  const existingUser = await usersCollection.findOne({
    email: normalizedEmail
  });

  if (existingUser) {
    throw new ApiError(409, "Email already registered.");
  }

  const hashedPassword = await bcrypt.hash(password, 10);

  try {
    await usersCollection.insertOne({
      name: name.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      createdAt: new Date()
    });
  } catch (err) {
    if (err.code === 11000) {
      throw new ApiError(409, "Email already registered.");
    }
    throw err;
  }

  return {
    message: "Account created successfully!"
  };
}

// User Login
async function login(email, password) {
  const normalizedEmail = email.trim().toLowerCase();

  const user = await usersCollection.findOne({
    email: normalizedEmail
  });

  if (
    !user ||
    !(await bcrypt.compare(password, user.password))
  ) {
    throw new ApiError(401, "Invalid email or password.");
  }

  const token = jwt.sign(
    { userId: user._id.toString() },
    process.env.JWT_SECRET,
    { expiresIn: "7d" }
  );

  return {
    message: "Login successful!",
    token,
    user: {
      name: user.name,
      email: user.email
    }
  };
}

// Find location coordinates
async function geocode(location) {
  const key = "geo:" + location.toLowerCase();

  if (cache.has(key)) {
    return cache.get(key);
  }

  const params = new URLSearchParams({
    q: location,
    format: "jsonv2",
    limit: "1",
    countrycodes: "in"
  });

  const data = await getJSON(
    `${NOMINATIM}?${params}`
  );

  if (!data.length) {
    throw new ApiError(
      404,
      "Location not found. Enter a valid Indian city or PIN code."
    );
  }

  const result = {
    lat: Number(data[0].lat),
    lon: Number(data[0].lon),
    label: data[0].display_name
  };

  cache.set(key, result);
  return result;
}

// Calculate distance
function distance(a, b) {
  const rad = n => n * Math.PI / 180;

  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);

  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) *
    Math.cos(rad(b.lat)) *
    Math.sin(dLon / 2) ** 2;

  return 6371 * 2 *
    Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

// Find restaurants
async function findPlaces(food, location, area) {
  const params = new URLSearchParams({
    q: `${food} in ${location}`,
    limit: "20"
  });

  const data = await getJSON(
    `${RESTAURANT_API}?${params}`
  );

  if (!Array.isArray(data.results)) {
    throw new ApiError(
      502,
      "Restaurant data is temporarily unavailable."
    );
  }

  const places = data.results.map(p => {
    const lat = Number(p.lat);
    const lon = Number(p.lon);

    const validCoordinates =
      Number.isFinite(lat) &&
      Number.isFinite(lon);

    return {
      id: p.id,
      name: p.name || "Restaurant",
      address:
        p.address ||
        [p.locality, p.city, p.state]
          .filter(Boolean)
          .join(", "),
      location: validCoordinates
        ? {
            latitude: lat,
            longitude: lon
          }
        : null,
      rating: p.rating_external?.value ?? null,
      reviewCount: p.rating_external?.count ?? 0,
      priceLevel: p.price_band ?? null,
      openNow: p.open_now ?? null,
      weekdayHours: p.hours ? [p.hours] : [],
      photo: p.photo || null,
      distance: validCoordinates
        ? distance(area, { lat, lon })
        : null,
      category: p.kind || "restaurant",
      cuisine: Array.isArray(p.cuisines)
        ? p.cuisines.join(", ")
        : "",
      nearby: false,
      matched: true,
      phone: p.phone || null,
      mapsUrl: p.maps_url || (
        validCoordinates
          ? `https://www.google.com/maps/search/?api=1&query=${lat},${lon}`
          : null
      ),
      restaurantUrl: p.url || null
    };
  });

  return places.sort(
    (a, b) =>
      (a.distance ?? Infinity) -
      (b.distance ?? Infinity)
  );
}

// Main restaurant search
async function search(food, location) {
  if (!food || !location) {
    throw new ApiError(
      400,
      "Enter both food and location."
    );
  }

  const area = await geocode(location);
  const results = await findPlaces(food, location, area);

  return {
    location: area.label,
    food,
    results,
    source: "IndiaRestros + OpenStreetMap",
    note: "Restaurant details are provided by IndiaRestros. Ratings and photos depend on available data."
  };
}

// YumSpot multilingual AI assistant
async function chatWithAI(message, language) {
  if (!process.env.GEMINI_API_KEY) {
    throw new ApiError(
      500,
      "AI service is not configured."
    );
  }

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
  });

  try {
    const result = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: `
You are YumSpot AI Food Assistant.

Help users with:
- Food recommendations
- Food preferences
- Cuisine suggestions
- Ingredients and recipes
- Budget-based food suggestions
- Vegetarian and non-vegetarian options

Always reply in ${language}.
Use simple, friendly language.
If the question is unrelated to food, politely guide the user back to food topics.

User message: ${message}
      `
    });

    return result.text ||
      "Sorry, I couldn't generate a response.";
  } catch (err) {
    console.error("Gemini error:", err.message);

    throw new ApiError(
      502,
      "AI is temporarily unavailable. Please try again."
    );
  }
}

// Create server
function createServer() {
  return http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      });

      res.end(JSON.stringify(body));
    };

    try {
      const url = new URL(req.url, "http://localhost");

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        });
        return res.end();
      }

      // Signup API
      if (
        req.method === "POST" &&
        url.pathname === "/api/signup"
      ) {
        const { name, email, password } = await readBody(req);

        const result = await signup(name, email, password);
        return send(201, result);
      }

      // Login API
      if (
        req.method === "POST" &&
        url.pathname === "/api/login"
      ) {
        const { email, password } = await readBody(req);

        if (
          typeof email !== "string" ||
          typeof password !== "string" ||
          !email.trim() ||
          !password
        ) {
          throw new ApiError(
            400,
            "Enter email and password."
          );
        }

        const result = await login(email, password);
        return send(200, result);
      }

      // AI chat API
      if (
        req.method === "POST" &&
        url.pathname === "/api/chat"
      ) {
        const { message, language } = await readBody(req);

        if (
          typeof message !== "string" ||
          !message.trim()
        ) {
          throw new ApiError(400, "Please enter a message.");
        }

        if (message.length > 2000) {
          throw new ApiError(
            400,
            "Please keep your message under 2000 characters."
          );
        }

        if (!SUPPORTED_LANGUAGES.includes(language)) {
          throw new ApiError(
            400,
            "Please select a supported language."
          );
        }

        const reply = await chatWithAI(
          message.trim(),
          language
        );

        return send(200, { reply });
      }

      if (req.method !== "GET") {
        throw new ApiError(405, "Method not allowed.");
      }

      // Restaurant search API
      if (url.pathname === "/api/search") {
        const food = (
          url.searchParams.get("food") || ""
        ).trim();

        const location = (
          url.searchParams.get("location") || ""
        ).trim();

        const result = await search(food, location);
        return send(200, result);
      }

      if (url.pathname === "/api/autocomplete") {
        return send(200, { suggestions: [] });
      }

      if (url.pathname === "/api/photo") {
        throw new ApiError(
          404,
          "Photo endpoint is not available."
        );
      }

      if (url.pathname === "/") {
        return send(200, {
          message: "YumSpot API is running!"
        });
      }

      throw new ApiError(404, "Not found.");

    } catch (err) {
      console.error("API error:", err);

      if (!res.headersSent) {
        send(err.status || 500, {
          error: err.message || "Something went wrong."
        });
      }
    }
  });
}

// Start server after database connection
async function startServer() {
  try {
    await connectDB();

    const server = createServer();

    server.listen(PORT, () => {
      console.log(
        `YumSpot API running on port ${PORT}`
      );
    });
  } catch (err) {
    console.error("Server startup failed:", err);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startServer();
}
