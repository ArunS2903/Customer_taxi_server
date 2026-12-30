'use strict';

const path = require('path');

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
const morgan = require('morgan');
const cookieParser = require('cookie-parser');

const { env } = require('./config/env');
const logger = require('./config/logger');
const routes = require('./routes');
const { notFoundHandler, errorHandler } = require('./middleware/error');
const { globalLimiter } = require('./middleware/rateLimit');

function isWhatsAppWebhookPath(pathOrUrl) {
  const prefix = String(env.apiPrefix || '/api/v1').replace(/\/+$/, '');
  const cleanPath = String(pathOrUrl || '').split('?')[0].replace(/\/+$/, '');
  return cleanPath === `${prefix}/webhooks/whatsapp`;
}

function createApp() {
  const app = express();

  // Needed for req.ip to be the client address rather than the proxy's when
  // deployed behind nginx / a platform load balancer. Without it the rate
  // limiters would key every request to the same address.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(helmet());

  /**
   * CORS applies to the Admin Web App and any browser-based tooling. A Flutter
   * mobile client sends no Origin header, so requests with no origin are
   * allowed through - blocking them would break the app while stopping nobody,
   * since a non-browser caller can set any origin it likes.
   */
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (!env.corsOrigins.length) return callback(null, true);
        if (env.corsOrigins.includes(origin)) return callback(null, true);
        return callback(new Error(`Origin ${origin} is not allowed by CORS.`));
      },
      credentials: true,
    })
  );

  // The admin panel's refresh token travels in an httpOnly cookie, so the
  // cookie header has to be parsed. The mobile client sends no cookies and is
  // unaffected.
  app.use(cookieParser());

  app.use(compression());

  // Preserve exact raw bytes for Meta WhatsApp X-Hub-Signature-256 verification
  // before the global JSON parser runs. All other routes continue through the
  // existing express.json middleware unchanged.
  app.post(
    `${String(env.apiPrefix || '/api/v1').replace(/\/+$/, '')}/webhooks/whatsapp`,
    express.raw({ type: 'application/json', limit: '1mb' }),
    (req, res, next) => {
      if (Buffer.isBuffer(req.body)) {
        req.rawBody = req.body;
      }
      next();
    }
  );

  // 100kb is generous for every endpoint here; the largest body is a booking.
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: true, limit: '100kb' }));

  app.use(
    morgan(env.isProduction ? 'combined' : 'dev', {
      stream: { write: (message) => logger.info(message.trim()) },
      // Health checks every few seconds would drown the log, and WhatsApp
      // webhook GET verification carries hub.verify_token in the query string.
      // Check req.originalUrl because Express rewrites req.path inside sub-routers
      // before morgan runs on response finish.
      skip: (req) => {
        const url = req.originalUrl || req.path;
        return url.split('?')[0].endsWith('/public/health') || isWhatsAppWebhookPath(url);
      },
    })
  );

  /**
   * Legacy locally stored vehicle photos. New uploads use MongoDB by default,
   * but old local URLs remain usable after switching providers.
   *
   * Mounted before the rate limiter, because a page showing five photos would
   * otherwise spend five of the caller's request budget on static files.
   *
   * `dotfiles: 'deny'` and the explicit `index: false` stop the directory
   * being browsable or serving anything beginning with a dot. Only files this
   * server wrote are in there, with random names, so there is nothing to
   * enumerate - but a static mount inside an API deserves the belt and braces.
   */
  if (['local', 'database'].includes(env.storage.provider)) {
    app.use(
      `/${env.storage.localDir}`,
      /**
       * Let another origin render these images.
       *
       * `helmet()` sets `Cross-Origin-Resource-Policy: same-origin` on every
       * response, which is the right default for an API and exactly wrong for
       * an image mount: the admin panel runs on its own origin (Vite on :5173),
       * so the browser refused every vehicle photo it asked for and the gallery
       * came up blank. These are photographs an operator chose to publish to a
       * mobile app - there is nothing here to protect from embedding, and the
       * filenames are random so the directory cannot be walked.
       *
       * Scoped to this mount. The API's own responses keep the strict default.
       */
      (req, res, next) => {
        res.set('Cross-Origin-Resource-Policy', 'cross-origin');
        next();
      },
      express.static(path.resolve(__dirname, '..', env.storage.localDir), {
        index: false,
        dotfiles: 'deny',
        // Random filenames mean a URL never changes content, so it can be
        // cached hard.
        maxAge: '30d',
        immutable: true,
        // Left at the default `true` deliberately: a deleted or unknown image
        // then falls through to notFoundHandler and answers with the API's
        // standard 404 envelope. With `false`, express.static raises its own
        // error and the generic handler reports a 500 for a simple
        // missing file.
        fallthrough: true,
      })
    );
  }

  // WhatsApp webhooks use their own dedicated webhookLimiter so Meta delivery
  // status bursts do not get throttled by the global per-IP budget.
  app.use((req, res, next) => {
    if (isWhatsAppWebhookPath(req.originalUrl || req.path)) return next();
    return globalLimiter(req, res, next);
  });

  app.get('/', (req, res) =>
    res.json({
      success: true,
      message: 'Taxi Customer API',
      data: { apiPrefix: env.apiPrefix, health: `${env.apiPrefix}/public/health` },
    })
  );

  app.use(env.apiPrefix, routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
