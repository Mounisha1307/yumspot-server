
import http from "node:http";
import { pathToFileURL } from "node:url";

const PORT = process.env.PORT || 5000;

const NOMINATIM =
  "https://nominatim.openstreetmap.org/search";

const RESTAURANT_API =
  "https://indiarestros.com/api/v1/restaurants";

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const cache = new Map();

async function getJSON(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30000),
    headers: {
      "User-Agent": "LavenFood/1.0 (student restaurant finder)",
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

// Calculate distance between two locations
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

// Search restaurants using IndiaRestros API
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

// Main search
async function search(food, location) {
  if (!food || !location) {
    throw new ApiError(
      400,
      "Enter both food and location."
    );
  }

  const area = await geocode(location);

  const results = await findPlaces(
    food,
    location,
    area
  );

  return {
    location: area.label,
    food,
    results,
    source: "IndiaRestros + OpenStreetMap",
    note: "Restaurant details are provided by IndiaRestros. Ratings and photos depend on available data."
  };
}

// Create server
function createServer() {
  return http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*"
      });

      res.end(JSON.stringify(body));
    };

    try {
      const url = new URL(
        req.url,
        "http://localhost"
      );

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        });

        return res.end();
      }

      if (req.method !== "GET") {
        throw new ApiError(
          405,
          "Method not allowed."
        );
      }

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
        return send(200, {
          suggestions: []
        });
      }

      if (url.pathname === "/api/photo") {
        throw new ApiError(
          404,
          "Photo endpoint is not available."
        );
      }

      if (url.pathname === "/") {
        return send(200, {
          message: "LavenFood API is running!"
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  createServer().listen(PORT, () => {
    console.log(
      `LavenFood Free API on http://localhost:${PORT}`
    );
  });
}
