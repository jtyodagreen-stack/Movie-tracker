// server.ts
import express from "express";
import cors from "cors";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
dotenv.config();
var __dirname = import.meta.dirname || path.dirname(fileURLToPath(import.meta.url));
async function createServer() {
  const app = express();
  app.use(cors());
  app.use(express.json());
  async function resolveMetadata(title, rawType) {
    const cleanTitle = title.trim();
    const isMovie = rawType === "Movie";
    if (!isMovie) {
      try {
        const tvRes = await fetch(
          `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(cleanTitle)}&embed=episodes`
        );
        if (tvRes.ok) {
          const data = await tvRes.json();
          if (data && data.name) {
            const year = data.premiered ? parseInt(data.premiered.substring(0, 4)) : (/* @__PURE__ */ new Date()).getFullYear();
            let genre = data.genres && data.genres.length > 0 ? data.genres[0] : "Drama";
            if (genre === "Science-Fiction") genre = "Sci-Fi";
            const episodes = data._embedded?.episodes || [];
            const maxEpisodes = episodes.length > 0 ? episodes.length : 8;
            const ratingNum = data.rating?.average ? Math.min(5, Math.max(1, Math.round(data.rating.average / 2))) : 4;
            const cleanSynopsis = data.summary ? data.summary.replace(/<[^>]*>?/gm, "").trim() : "";
            const posterUrl = data.image?.original || data.image?.medium || "";
            const backdropUrl = data.image?.original || posterUrl || "";
            return {
              title: data.name,
              year: isNaN(year) ? (/* @__PURE__ */ new Date()).getFullYear() : year,
              genre,
              maxEpisodes,
              ratingNum,
              synopsis: cleanSynopsis,
              posterUrl,
              backdropUrl,
              type: "Series"
            };
          }
        }
      } catch (e) {
        console.warn("TVMaze query notice:", e);
      }
    }
    try {
      const searchTerms = isMovie ? `${cleanTitle} film` : cleanTitle;
      const wikiSearchRes = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchTerms)}&format=json&origin=*`
      );
      if (wikiSearchRes.ok) {
        const searchData = await wikiSearchRes.json();
        const firstHit = searchData.query?.search?.[0];
        if (firstHit && firstHit.title) {
          const summaryRes = await fetch(
            `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(firstHit.title)}`
          );
          if (summaryRes.ok) {
            const summaryData = await summaryRes.json();
            const yearMatch = (summaryData.title + " " + (summaryData.extract || "")).match(/\b(19\d{2}|20\d{2})\b/);
            const year = yearMatch ? parseInt(yearMatch[1]) : (/* @__PURE__ */ new Date()).getFullYear();
            const poster = summaryData.originalimage?.source || summaryData.thumbnail?.source || "";
            const extract = summaryData.extract || "";
            let genre = "Drama";
            if (/sci-fi|science fiction|space|futuristic/i.test(extract)) genre = "Sci-Fi";
            else if (/comedy|humor|satire|sitcom/i.test(extract)) genre = "Comedy";
            else if (/horror|scary|paranormal|monster/i.test(extract)) genre = "Horror";
            else if (/action|superhero|heist|espionage/i.test(extract)) genre = "Action";
            else if (/thriller|mystery|crime|detective/i.test(extract)) genre = "Thriller";
            else if (/animation|animated|anime/i.test(extract)) genre = "Animation";
            else if (/documentary|biographical|history/i.test(extract)) genre = "Documentary";
            return {
              title: cleanTitle,
              year,
              genre,
              maxEpisodes: isMovie ? 1 : 8,
              ratingNum: 4,
              synopsis: extract.slice(0, 320) + (extract.length > 320 ? "..." : ""),
              posterUrl: poster,
              backdropUrl: poster,
              type: isMovie ? "Movie" : extract.toLowerCase().includes("television series") ? "Series" : "Movie"
            };
          }
        }
      }
    } catch (e) {
      console.warn("Wikipedia query notice:", e);
    }
    try {
      const searchRes = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanTitle)}`);
      if (searchRes.ok) {
        const results = await searchRes.json();
        if (results && results.length > 0 && results[0].show) {
          const s = results[0].show;
          const year = s.premiered ? parseInt(s.premiered.substring(0, 4)) : (/* @__PURE__ */ new Date()).getFullYear();
          let genre = s.genres && s.genres.length > 0 ? s.genres[0] : "Drama";
          if (genre === "Science-Fiction") genre = "Sci-Fi";
          const ratingNum = s.rating?.average ? Math.min(5, Math.max(1, Math.round(s.rating.average / 2))) : 4;
          const cleanSynopsis = s.summary ? s.summary.replace(/<[^>]*>?/gm, "").trim() : "";
          const posterUrl = s.image?.original || s.image?.medium || "";
          return {
            title: s.name || cleanTitle,
            year: isNaN(year) ? (/* @__PURE__ */ new Date()).getFullYear() : year,
            genre,
            maxEpisodes: 8,
            ratingNum,
            synopsis: cleanSynopsis,
            posterUrl,
            backdropUrl: posterUrl,
            type: "Series"
          };
        }
      }
    } catch (e) {
      console.warn("Secondary search notice:", e);
    }
    return {
      title: cleanTitle,
      year: (/* @__PURE__ */ new Date()).getFullYear(),
      genre: "Drama",
      maxEpisodes: isMovie ? 1 : 8,
      ratingNum: 4,
      synopsis: `Details for ${cleanTitle}`,
      posterUrl: "",
      backdropUrl: "",
      type: isMovie ? "Movie" : "Series"
    };
  }
  app.post("/api/metadata/fetch", async (req, res) => {
    try {
      const { title, type } = req.body;
      if (!title) {
        return res.status(400).json({ error: "Title is required" });
      }
      const openData = await resolveMetadata(title, type);
      if (openData && (openData.posterUrl || openData.synopsis)) {
        return res.json(openData);
      }
      if (process.env.GEMINI_API_KEY) {
        try {
          const ai = new GoogleGenAI({
            apiKey: process.env.GEMINI_API_KEY,
            httpOptions: {
              headers: {
                "User-Agent": "aistudio-build"
              }
            }
          });
          const prompt = `Find metadata for the ${type || "show/movie"} titled "${title}". Return valid JSON with title, year (number), genre (single string like Drama, Action, Sci-Fi), maxEpisodes (number), ratingNum (number 1-5), synopsis (string), posterUrl (string), backdropUrl (string), type ("Series" or "Movie").`;
          const response = await ai.models.generateContent({
            model: "gemini-3.8-flash",
            contents: prompt,
            config: {
              responseMimeType: "application/json"
            }
          });
          const geminiData = JSON.parse(response.text || "{}");
          if (geminiData && geminiData.title) {
            return res.json({
              ...openData,
              ...geminiData,
              posterUrl: geminiData.posterUrl || openData.posterUrl,
              backdropUrl: geminiData.backdropUrl || openData.backdropUrl
            });
          }
        } catch (geminiError) {
          console.warn("Gemini fallback notice (using open metadata):", geminiError.message || geminiError);
        }
      }
      return res.json(openData);
    } catch (error) {
      console.warn("Metadata fetch fallback notice:", error);
      return res.json({
        title: req.body?.title || "Unknown Title",
        year: (/* @__PURE__ */ new Date()).getFullYear(),
        genre: "Drama",
        maxEpisodes: 8,
        ratingNum: 4,
        synopsis: "",
        posterUrl: "",
        backdropUrl: "",
        type: req.body?.type || "Series"
      });
    }
  });
  app.post("/api/feedback/send", async (req, res) => {
    try {
      const { type, message, userEmail, userAgent, firstName, lastName, fullName, ipAddress } = req.body;
      if (!message || !message.trim()) {
        return res.status(400).json({ error: "Message content is required" });
      }
      const clientIp = ipAddress || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "Unknown";
      const resolvedName = fullName || `${firstName || ""} ${lastName || ""}`.trim() || "Anonymous";
      const timestamp = (/* @__PURE__ */ new Date()).toISOString();
      const reportEntry = {
        id: Date.now().toString(36),
        timestamp,
        type: type || "feedback",
        firstName: firstName || "",
        lastName: lastName || "",
        fullName: resolvedName,
        ipAddress: clientIp,
        message: message.trim(),
        userEmail: userEmail || "jtyodagreen@gmail.com",
        userAgent: userAgent || "ShowFlix Web App",
        targetRecipient: "jtyodagreen@gmail.com"
      };
      console.log("==================================================");
      console.log("\u{1F4E7} [DIRECT REPORT RECEIVED FOR jtyodagreen@gmail.com]");
      console.log(JSON.stringify(reportEntry, null, 2));
      console.log("==================================================");
      try {
        const logPath = path.resolve(__dirname, "feedback_reports.json");
        let existing = [];
        if (fs.existsSync(logPath)) {
          existing = JSON.parse(fs.readFileSync(logPath, "utf-8") || "[]");
        }
        existing.unshift(reportEntry);
        fs.writeFileSync(logPath, JSON.stringify(existing, null, 2));
      } catch (fsErr) {
        console.warn("Feedback file log notice:", fsErr);
      }
      let emailDispatched = false;
      try {
        const mailRes = await fetch("https://formsubmit.co/ajax/jtyodagreen@gmail.com", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept": "application/json"
          },
          body: JSON.stringify({
            _subject: `ShowFlix [${(type || "Feedback").toUpperCase()}] Report from ${resolvedName}`,
            _template: "table",
            _captcha: "false",
            category: type || "feedback",
            first_name: firstName || "Not provided",
            last_name: lastName || "Not provided",
            full_name: resolvedName,
            ip_address: clientIp,
            user_email: userEmail || "jtyodagreen@gmail.com",
            report_message: message.trim(),
            submitted_at: timestamp,
            app_version: "v1.0.0"
          })
        });
        if (mailRes.ok) {
          emailDispatched = true;
          console.log("\u2705 Real email dispatched successfully to jtyodagreen@gmail.com");
        } else {
          console.warn("Email dispatch service response status:", mailRes.status);
        }
      } catch (emailErr) {
        console.warn("Email dispatch service notice:", emailErr);
      }
      return res.json({
        success: true,
        emailDispatched,
        message: "Report sent and emailed directly to jtyodagreen@gmail.com!"
      });
    } catch (err) {
      console.error("Direct feedback endpoint error:", err);
      return res.status(500).json({ error: "Server error sending report directly." });
    }
  });
  app.post("/api/sheet-webhook", (req, res) => {
    try {
      const { sheetName, row, column, value, timestamp } = req.body || {};
      console.log(`[Google Sheet Webhook] Edit detected on sheet "${sheetName}" at row ${row}, col ${column}: "${value}" at ${timestamp}`);
      return res.json({ success: true, message: "Webhook received and logged successfully" });
    } catch (err) {
      console.error("Webhook endpoint error:", err);
      return res.status(500).json({ error: "Webhook processing error" });
    }
  });
  const publicDir = path.join(__dirname, "public");
  const distPath = path.join(__dirname, "dist");
  const distIndexPath = path.join(distPath, "index.html");
  const hasDist = fs.existsSync(distIndexPath);
  app.use(express.static(publicDir));
  const serveStaticHtml = (filename) => (_req, res) => {
    const pubFile = path.join(publicDir, filename);
    const distFile = path.join(distPath, filename);
    if (fs.existsSync(distFile)) {
      return res.sendFile(distFile);
    }
    if (fs.existsSync(pubFile)) {
      return res.sendFile(pubFile);
    }
    return res.status(404).send("Not Found");
  };
  app.get("/ads.txt", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send("google.com, pub-5087450059107666, DIRECT, f08c47fec0942fa0\n");
  });
  app.get("/robots.txt", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const robotsFile = path.join(publicDir, "robots.txt");
    if (fs.existsSync(robotsFile)) {
      return res.sendFile(robotsFile);
    }
    res.send("User-agent: *\nAllow: /\n\nUser-agent: Mediapartners-Google\nAllow: /\n\nUser-agent: Googlebot\nAllow: /\n\nSitemap: https://show-flix.co.uk/sitemap.xml\n");
  });
  app.get("/sitemap.xml", (_req, res) => {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    const sitemapFile = path.join(publicDir, "sitemap.xml");
    if (fs.existsSync(sitemapFile)) {
      return res.sendFile(sitemapFile);
    }
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://show-flix.co.uk/</loc><priority>1.0</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/</loc><priority>0.95</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/severance-season-2-analysis.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/the-bear-season-3-breakdown.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/stranger-things-5-anticipation-review.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/the-last-of-us-season-2-expectations.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/fallout-season-1-adaptation-review.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/shogun-masterpiece-review.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/arcane-act-breakdown.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/reviews/dune-part-two-cinematic-review.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/</loc><priority>0.95</priority></url>
  <url><loc>https://show-flix.co.uk/guides/tv-series-tracking-guide.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/streaming-guide-2025.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/upcoming-releases-radar.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/watchlist-organization.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/offline-media-tracking-guide.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/guides/binge-watching-psychology-guide.html</loc><priority>0.9</priority></url>
  <url><loc>https://show-flix.co.uk/welcome.html</loc><priority>0.8</priority></url>
  <url><loc>https://show-flix.co.uk/about.html</loc><priority>0.8</priority></url>
  <url><loc>https://show-flix.co.uk/contact.html</loc><priority>0.8</priority></url>
  <url><loc>https://show-flix.co.uk/privacy.html</loc><priority>0.7</priority></url>
  <url><loc>https://show-flix.co.uk/terms.html</loc><priority>0.7</priority></url>
</urlset>`);
  });
  app.get(["/welcome", "/welcome.html"], serveStaticHtml("welcome.html"));
  app.get(["/about", "/about.html"], serveStaticHtml("about.html"));
  app.get(["/contact", "/contact.html"], serveStaticHtml("contact.html"));
  app.get(["/privacy", "/privacy.html"], serveStaticHtml("privacy.html"));
  app.get(["/terms", "/terms.html"], serveStaticHtml("terms.html"));
  app.get(["/reviews", "/reviews/", "/reviews/index.html"], (_req, res) => {
    const pubHub = path.join(publicDir, "reviews", "index.html");
    const distHub = path.join(distPath, "reviews", "index.html");
    if (fs.existsSync(distHub)) return res.sendFile(distHub);
    if (fs.existsSync(pubHub)) return res.sendFile(pubHub);
    return res.status(404).send("Reviews Hub Not Found");
  });
  app.get(["/reviews/:slug", "/reviews/:slug.html"], (req, res) => {
    const rawSlug = req.params.slug.replace(/\.html$/, "");
    const candidateFile = `${rawSlug}.html`;
    const pubReview = path.join(publicDir, "reviews", candidateFile);
    const distReview = path.join(distPath, "reviews", candidateFile);
    if (fs.existsSync(distReview)) return res.sendFile(distReview);
    if (fs.existsSync(pubReview)) return res.sendFile(pubReview);
    return res.status(404).send("Review Not Found");
  });
  app.get(["/guides", "/guides/", "/guides/index.html"], (_req, res) => {
    const pubHub = path.join(publicDir, "guides", "index.html");
    const distHub = path.join(distPath, "guides", "index.html");
    if (fs.existsSync(distHub)) return res.sendFile(distHub);
    if (fs.existsSync(pubHub)) return res.sendFile(pubHub);
    return res.status(404).send("Guides Hub Not Found");
  });
  app.get(["/guides/:slug", "/guides/:slug.html"], (req, res) => {
    const rawSlug = req.params.slug.replace(/\.html$/, "");
    const candidateFile = `${rawSlug}.html`;
    const pubGuide = path.join(publicDir, "guides", candidateFile);
    const distGuide = path.join(distPath, "guides", candidateFile);
    if (fs.existsSync(distGuide)) {
      return res.sendFile(distGuide);
    }
    if (fs.existsSync(pubGuide)) {
      return res.sendFile(pubGuide);
    }
    return res.status(404).send("Guide Not Found");
  });
  if (hasDist) {
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      if (req.path.includes(".") || req.path.startsWith("/assets/")) {
        return res.status(404).send("Not Found");
      }
      if (fs.existsSync(distIndexPath)) {
        return res.sendFile(distIndexPath);
      }
      const rootIndex = path.resolve(__dirname, "index.html");
      if (fs.existsSync(rootIndex)) {
        return res.sendFile(rootIndex);
      }
      res.status(404).send("Not Found");
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "custom"
    });
    app.use(vite.middlewares);
    app.get("*", async (req, res, next) => {
      try {
        const url = req.originalUrl;
        const indexPath = path.resolve(__dirname, "index.html");
        let template = fs.readFileSync(indexPath, "utf-8");
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ "Content-Type": "text/html" }).end(template);
      } catch (e) {
        vite.ssrFixStacktrace(e);
        next(e);
      }
    });
  }
  const port = Number(process.env.PORT) || 3e3;
  app.listen(port, "0.0.0.0", () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });
}
createServer();
