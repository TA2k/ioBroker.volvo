'use strict';

/*
 * Created with @iobroker/create-adapter v1.20.0
 */

const utils = require('@iobroker/adapter-core');
const axios = require('axios').default;
const qs = require('qs');
const Json2iob = require('json2iob');
const { extractKeys } = require('./lib/extractKeys');
const { createPkce, createDpopKey, createDpopProof, parseLoginPage, readJwtClaims, volvoIdRegion } = require('./lib/volvoAuth');
const { parseWallboxIds, wallboxObjectId, sessionWindow, summarizeSessions } = require('./lib/wallbox');

// Volvo ID on Keycloak (replaces PingFederate on volvoid.eu.volvocars.com, see AGENTS.md)
const AUTH_ISSUER = 'https://auth.volvocars.com/realms/volvocars';
const AUTH_URL = AUTH_ISSUER + '/protocol/openid-connect/auth';
const TOKEN_URL = AUTH_ISSUER + '/protocol/openid-connect/token';
// Keycloak client of the Volvo Cars app (7.5+): Authorization Code + PKCE, refresh token bound to a DPoP key
const CLIENT_ID = 'vid-cm4ztba91ce0fc2fa4bz';
const REDIRECT_URI = 'vca://www.volvocars.com/l/vca/oauth/callback';
// With "remember me" Volvo grants a sliding 90-day session, without it only 30 minutes
const MIN_EXPECTED_SESSION_SECONDS = 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
// Energy Device API: Volvo wallboxes only, addressed by the EVSE ID from the owner's documents
const WALLBOX_API = 'https://api.volvocars.com/energy-device/v1';
const WALLBOX_SESSION_DAYS = 7;
const CLIENT_REJECTED_MESSAGE =
  'Volvo rejected the OAuth client used by this adapter (invalid_client). Volvo has disabled this client ID, ' +
  'so a new login will not help until the adapter is updated. Data updates are paused. ' +
  'See https://github.com/TA2k/ioBroker.volvo/issues/155';
const AUTH_SCOPES = [
  'openid',
  'conve:brake_status',
  'conve:climatization_start_stop',
  'conve:command_accessibility',
  'conve:commands',
  'conve:diagnostics_engine_status',
  'conve:diagnostics_workshop',
  'conve:doors_status',
  'conve:engine_status',
  'conve:fuel_status',
  'conve:honk_flash',
  'conve:lock',
  'conve:lock_status',
  'conve:navigation',
  'conve:odometer_status',
  'conve:trip_statistics',
  'conve:tyre_status',
  'conve:unlock',
  'conve:vehicle_relation',
  'conve:warnings',
  'conve:windows_status',
  'energy:battery_charge_level',
  'energy:charging_connection_status',
  'energy:charging_system_status',
  'energy:electric_range',
  'energy:estimated_charging_time',
  'energy:recharge_status',
  'energy:state:read',
  'energy_device:wallbox:control',
  'energy_device:wallbox:read',
  'energy_device:wallbox:write',
  'location:read',
].join(' ');

class Volvo extends utils.Adapter {
  /**
   * @param {Partial<ioBroker.AdapterOptions>} [options={}]
   */
  constructor(options) {
    super({
      ...options,
      name: 'volvo',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onMessage.bind(this));

    this.json2iob = new Json2iob(this);
    this.session = {};
    this.authFlow = null;
    this.authCookies = {};
    this.dpopKey = null;
    this.requestClient = axios.create();
    this.extractKeys = extractKeys;
    this.updateInterval = null;
    this.timeout = null;
    this.vinArray = [];
    // object ID part -> EVSE ID of the configured wallboxes
    this.wallboxes = new Map();
    this.wallboxWarnings = new Set();
    this.isStopping = false;
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    try {
      // Note: password is automatically decrypted by adapter-core (encryptedNative in io-package.json)
      // No manual decrypt needed.
      this.log.debug('Adapter starting up...');
      this.setState('info.connection', false, true);
      this.subscribeStates('*');

      // Always use new Connected Vehicle API (old VOC API is dead)
      await this.newLogin();
      if (this.session.access_token) {
        if (this.config.vccapikey) {
          await this.getDeviceList();
          await this._setupWallboxes();
          await this.updateDevice();
        } else {
          this.log.warn('No VCC API key configured. Please enter your API key in the adapter settings.');
        }
        this.updateInterval = this.setInterval(async () => {
          await this.updateDevice();
        }, this.config.interval * 60 * 1000);
        // Refresh token before it expires (5 min before expiry, min 60s)
        const refreshMs = Math.max(60, (this.session.expires_in || 1799) - 300) * 1000;
        this.log.info(`Token refresh scheduled every ${Math.round(refreshMs / 1000)}s`);
        this.refreshTokenInterval = this.setInterval(() => {
          this.refreshToken();
        }, refreshMs);
      } else {
        // No valid session yet — wait for the OTP login via sendTo from the admin UI
        // Keep-alive interval so ioBroker doesn't terminate idle daemon
        this.keepAliveInterval = this.setInterval(() => {
          this.log.debug('Waiting for login...');
        }, 60000);
      }
    } catch (error) {
      this.log.error(`Startup error: ${error.message}`);
      this.log.error(error.stack);
      // Stay alive even after errors — user can fix config and re-login via admin
      this.log.info('Adapter staying alive despite startup error. Please check adapter settings.');
      this.keepAliveInterval = this.setInterval(() => {
        this.log.debug('Waiting for login after error...');
      }, 60000);
    }
  }
  /**
   * Store Set-Cookie headers of an auth response in the per-host cookie jar.
   */
  _storeCookies(host, response) {
    const setCookies = response.headers['set-cookie'];
    if (!setCookies) return;
    const jar = this.authCookies[host] || {};
    for (const raw of setCookies) {
      const pair = raw.split(';')[0];
      const separator = pair.indexOf('=');
      const name = (separator === -1 ? pair : pair.slice(0, separator)).trim();
      if (!name) continue;
      if (separator === -1 || pair.slice(separator + 1) === '') {
        delete jar[name];
      } else {
        jar[name] = pair;
      }
    }
    this.authCookies[host] = jar;
  }

  /**
   * Browser-like auth request: keeps cookies per host and follows redirects
   * until a page is returned or Volvo redirects to the app callback.
   * @returns {Promise<{html?: string, code?: string, error?: string}>}
   */
  async _authFetch(method, url, form) {
    for (let hop = 0; hop < 10; hop++) {
      if (url.startsWith('http://')) {
        url = 'https://' + url.slice(7);
      }
      const host = new URL(url).host;
      const headers = { Cookie: Object.values(this.authCookies[host] || {}).join('; ') };
      if (form) {
        headers['content-type'] = 'application/x-www-form-urlencoded';
      }
      const res = await this.requestClient({
        method,
        url,
        headers,
        data: form ? qs.stringify(form) : undefined,
        maxRedirects: 0,
        responseType: 'text',
        validateStatus: () => true,
      });
      this._storeCookies(host, res);
      const location = res.headers.location;
      if (res.status >= 300 && res.status < 400 && location) {
        if (location.startsWith(REDIRECT_URI)) {
          const params = new URL(location).searchParams;
          return { code: params.get('code') || undefined, error: params.get('error_description') || params.get('error') || undefined };
        }
        url = new URL(location, url).toString();
        method = 'get';
        form = null;
        continue;
      }
      if (res.status >= 400) {
        throw new Error(`Auth request failed: ${res.status} ${url.split('?')[0]}`);
      }
      return { html: String(res.data) };
    }
    throw new Error('Too many redirects during Volvo login');
  }

  /**
   * Refresh token request, signed with the DPoP key the tokens are bound to.
   */
  _refreshTokenConfig(refreshToken) {
    return {
      method: 'post',
      url: TOKEN_URL,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        DPoP: createDpopProof(this.dpopKey, 'POST', TOKEN_URL),
      },
      data: qs.stringify({
        grant_type: 'refresh_token',
        client_id: CLIENT_ID,
        refresh_token: refreshToken,
      }),
    };
  }

  /**
   * Load the DPoP key of the stored login, or null if there is none.
   */
  async _loadDpopKey() {
    const keyState = await this.getStateAsync('auth.dpopKey');
    if (!keyState || !keyState.val) return null;
    try {
      return JSON.parse(String(keyState.val));
    } catch {
      return null;
    }
  }

  /**
   * Login with the stored refresh token. Without one, wait for the OTP login from the admin UI.
   */
  async newLogin() {
    // Try refresh token from stored state first
    const storedTokenState = await this.getStateAsync('auth.refreshToken');
    this.dpopKey = await this._loadDpopKey();
    const storedIssuer = (readJwtClaims(storedTokenState && storedTokenState.val) || {}).iss;
    if (storedTokenState && storedTokenState.val && (!this.dpopKey || storedIssuer !== AUTH_ISSUER)) {
      // Logins before 4.0.0 come from Volvo's old login system (PingFederate) and cannot be moved to Keycloak
      this.log.warn(
        'Volvo moved its login to a new system. The stored login cannot be taken over, please log in once again: ' +
          'click "Start Login (Send OTP)" in the adapter settings and submit the OTP from the email.',
      );
      await this.setStateAsync('auth.refreshToken', '', true);
      if (this.dpopKey) {
        await this.setStateAsync('auth.dpopKey', '', true);
        this.dpopKey = null;
      }
      return;
    } else if (storedTokenState && storedTokenState.val) {
      this.log.info('Trying stored refresh token...');
      try {
        const res = await this.requestClient(this._refreshTokenConfig(String(storedTokenState.val)));
        this.log.info('Login via stored refresh token successful');
        // Volvo rotates the refresh token, keep the old one only if none is returned
        if (!res.data.refresh_token) {
          res.data.refresh_token = storedTokenState.val;
        }
        this.session = res.data;
        await this._persistTokens();
        this.setState('info.connection', true, true);
        return;
      } catch (err) {
        if (this._isClientRejected(err)) {
          this.log.error(CLIENT_REJECTED_MESSAGE);
          return;
        }
        this.log.warn('Stored refresh token expired or invalid, need fresh OTP login');
      }
    }

    // No valid refresh token — the OTP login is only started from the admin UI
    if (!this.config.user || !this.config.password) {
      this.log.warn('No credentials configured. Please enter your Volvo ID email and password in the adapter settings.');
      return;
    }
    this.log.warn('Not logged in. Please click "Start Login (Send OTP)" in the adapter settings and submit the OTP from the email.');
  }

  /**
   * Open the Volvo ID login page, submit the credentials and persist the flow state.
   * This triggers the OTP email from Volvo.
   */
  async _startLoginFlow(user, password, region) {
    this.authCookies = {};
    this.authFlow = null;
    const pkce = createPkce();
    const params = qs.stringify({
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: AUTH_SCOPES,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      acr_values: 'urn:volvoid:aal:bronze:2sv',
    });
    let loginPage = parseLoginPage((await this._authFetch('get', AUTH_URL + '?' + params)).html);
    if (loginPage.pageId === 'region-select' && loginPage.action) {
      const regionValue = volvoIdRegion(region);
      this.log.debug('Region selection page, choosing "' + regionValue + '"');
      loginPage = parseLoginPage((await this._authFetch('post', loginPage.action, { region: regionValue })).html);
    }
    if (loginPage.pageId !== 'login' || !loginPage.action) {
      throw new Error('Unexpected Volvo login page: ' + (loginPage.pageId || 'unknown'));
    }
    this.log.debug('Login page loaded, submitting credentials');

    // rememberMe extends the Keycloak session from 30 minutes to a sliding 90 days
    const otpPage = parseLoginPage(
      (await this._authFetch('post', loginPage.action, { username: user, password, credentialId: '', rememberMe: 'on' })).html,
    );
    if (otpPage.pageId !== 'login-otp-email' || !otpPage.action) {
      throw new Error('Volvo did not ask for an OTP: ' + (otpPage.message || otpPage.pageId || 'unknown response'));
    }

    // Persist flow state so OTP submission can survive adapter restart
    this.authFlow = { action: otpPage.action, verifier: pkce.verifier };
    await this._persistAuthFlowState();
  }

  /**
   * Submit the OTP to the current login flow and exchange the returned code for tokens.
   */
  async _submitOtp(otp) {
    const result = await this._authFetch('post', this.authFlow.action, { otp: String(otp).trim() });
    if (!result.code) {
      const page = parseLoginPage(result.html);
      if (page.pageId === 'login-otp-email' && page.action) {
        // Wrong OTP: Volvo shows the form again with a new action, keep it for the next attempt
        this.authFlow.action = page.action;
        await this._persistAuthFlowState();
        throw new Error('OTP rejected: ' + (page.message || 'invalid code'));
      }
      this.authFlow = null;
      await this._clearAuthFlowState();
      throw new Error(
        'Login session is no longer valid (' + (result.error || page.message || page.pageId || 'unknown response') + '). Please click "Start Login (Send OTP)" again.',
      );
    }
    await this._exchangeCodeForTokens(result.code, this.authFlow.verifier);
    this.authFlow = null;
    await this._clearAuthFlowState();
  }

  /**
   * Persist the auth flow state (OTP form action, PKCE verifier, cookies) to survive adapter restarts.
   */
  async _persistAuthFlowState() {
    await this.setObjectNotExistsAsync('auth.flowId', {
      type: 'state',
      common: { name: 'Auth Flow ID', type: 'string', role: 'text', read: true, write: false },
      native: {},
    });
    await this.setObjectNotExistsAsync('auth.flowVerifier', {
      type: 'state',
      common: { name: 'Auth Flow PKCE Verifier', type: 'string', role: 'text', read: true, write: false },
      native: {},
    });
    await this.setObjectNotExistsAsync('auth.flowCookies', {
      type: 'state',
      common: { name: 'Auth Flow Cookies', type: 'string', role: 'text', read: true, write: false },
      native: {},
    });
    await this.setStateAsync('auth.flowId', this.authFlow.action, true);
    await this.setStateAsync('auth.flowVerifier', this.authFlow.verifier, true);
    await this.setStateAsync('auth.flowCookies', JSON.stringify(this.authCookies), true);
  }

  /**
   * Restore the auth flow from persisted state (e.g. after a restart between "Start login" and "Submit OTP").
   */
  async _loadAuthFlowState() {
    const actionState = await this.getStateAsync('auth.flowId');
    const verifierState = await this.getStateAsync('auth.flowVerifier');
    const cookiesState = await this.getStateAsync('auth.flowCookies');
    if (!actionState?.val || !verifierState?.val) {
      return false;
    }
    this.authFlow = { action: String(actionState.val), verifier: String(verifierState.val) };
    try {
      this.authCookies = JSON.parse(String(cookiesState?.val || '{}'));
    } catch {
      this.authCookies = {};
    }
    return true;
  }

  /**
   * Exchange an authorization code for DPoP-bound tokens and store the session.
   */
  async _exchangeCodeForTokens(authCode, verifier) {
    const dpopKey = createDpopKey();
    const tokenRes = await this.requestClient({
      method: 'post',
      url: TOKEN_URL,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        DPoP: createDpopProof(dpopKey, 'POST', TOKEN_URL),
      },
      data: qs.stringify({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        code: authCode,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }),
    });

    this.log.info('Login successful');
    this.session = tokenRes.data;
    this.dpopKey = dpopKey;
    await this._persistTokens();
    await this.setStateAsync('auth.loginTimestamp', Date.now(), true);
    this.setState('info.connection', true, true);
    const sessionSeconds = Number(tokenRes.data.refresh_expires_in) || 0;
    if (sessionSeconds && sessionSeconds < MIN_EXPECTED_SESSION_SECONDS) {
      this.log.warn(
        `Volvo granted only a short login session (${Math.round(sessionSeconds / 60)} minutes). ` +
          'If the adapter is stopped for longer than that, a new OTP login will be required.',
      );
    }
  }

  /**
   * Time of the last OTP login in ms, or 0 if unknown.
   */
  async _getLoginTimestamp() {
    const loginState = await this.getStateAsync('auth.loginTimestamp');
    return loginState && loginState.val ? Number(loginState.val) : 0;
  }

  /**
   * Clear persisted auth flow state after a successful login.
   */
  async _clearAuthFlowState() {
    try {
      await this.setStateAsync('auth.flowId', '', true);
      await this.setStateAsync('auth.flowVerifier', '', true);
      await this.setStateAsync('auth.flowCookies', '', true);
    } catch (_e) {
      // ignore - states might not exist yet
    }
  }

  /**
   * Persist tokens so they survive adapter restarts.
   */
  async _persistTokens() {
    await this.setObjectNotExistsAsync('auth', {
      type: 'channel',
      common: { name: 'Authentication' },
      native: {},
    });
    await this.setObjectNotExistsAsync('auth.refreshToken', {
      type: 'state',
      common: { name: 'Refresh Token', type: 'string', role: 'text', read: true, write: false },
      native: {},
    });
    await this.setObjectNotExistsAsync('auth.loginTimestamp', {
      type: 'state',
      common: { name: 'Last OTP login', type: 'number', role: 'date', read: true, write: false },
      native: {},
    });
    await this.setObjectNotExistsAsync('auth.dpopKey', {
      type: 'state',
      common: { name: 'DPoP key of the login', type: 'string', role: 'json', read: true, write: false },
      native: {},
    });
    if (this.session.refresh_token) {
      await this.setStateAsync('auth.refreshToken', this.session.refresh_token, true);
    }
    if (this.dpopKey) {
      await this.setStateAsync('auth.dpopKey', JSON.stringify(this.dpopKey), true);
    }
  }

  /**
   * Wrap requestClient with retry logic and exponential backoff.
   * Retries up to 3 times on HTTP 429, 500, 502, 503, 504.
   * @param {object | (() => object)} configOrFactory request config, or a function building one per attempt
   */
  async apiRequest(configOrFactory) {
    const retryStatuses = [429, 500, 502, 503, 504];
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const config = typeof configOrFactory === 'function' ? configOrFactory() : configOrFactory;
      try {
        return await this.requestClient(config);
      } catch (error) {
        const status = error.response && error.response.status;
        if (attempt < maxRetries && status && retryStatuses.includes(status)) {
          const delay = Math.pow(2, attempt + 1) * 1000; // 2s, 4s, 8s
          this.log.warn(`API request to ${config.url} failed with ${status}, retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries})`);
          await new Promise(resolve => this.setTimeout(resolve, delay));
        } else {
          throw error;
        }
      }
    }
  }

  /**
   * Handle messages from admin UI (OTP login flow).
   */
  async onMessage(obj) {
    if (!obj || !obj.command) return;

    if (obj.command === 'startLogin') {
      // Phase 1: Start auth flow and submit credentials, trigger OTP email
      try {
        const msg = obj.message || {};
        const user = msg.user || this.config.user;
        const password = msg.password || this.config.password;
        if (!user || !password) {
          this.sendTo(obj.from, obj.command, { error: 'Username and password are required. Please save settings first.' }, obj.callback);
          return;
        }
        await this._startLoginFlow(user, password, msg.region || this.config.region);
        this.sendTo(obj.from, obj.command, { result: 'OTP sent to your email' }, obj.callback);
      } catch (error) {
        this.log.warn('Start Login failed: ' + error.message);
        this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
      }
    } else if (obj.command === 'submitOtp') {
      // Phase 2: Submit OTP, get tokens
      try {
        if (!this.authFlow && !(await this._loadAuthFlowState())) {
          this.sendTo(obj.from, obj.command, { error: 'No active login flow. Start login first.' }, obj.callback);
          return;
        }
        await this._submitOtp((obj.message || {}).otp || '');

        // Clear keep-alive if it was running
        if (this.keepAliveInterval) {
          clearInterval(this.keepAliveInterval);
          this.keepAliveInterval = null;
        }

        // Start data fetching (errors here are non-fatal, data will be fetched on next cycle)
        if (this.config.vccapikey) {
          try {
            await this.getDeviceList();
            await this._setupWallboxes();
            await this.updateDevice();
          } catch (fetchErr) {
            this.log.warn('Initial data fetch after login failed: ' + fetchErr.message);
          }
        } else {
          this.log.warn('No VCC API key configured. Please enter your API key in the adapter settings.');
        }
        if (!this.updateInterval) {
          this.updateInterval = this.setInterval(async () => {
            await this.updateDevice();
          }, this.config.interval * 60 * 1000);
        }
        if (!this.refreshTokenInterval) {
          const refreshMs = Math.max(60, (this.session.expires_in || 1799) - 300) * 1000;
          this.refreshTokenInterval = this.setInterval(() => {
            this.refreshToken();
          }, refreshMs);
        }

        this.sendTo(obj.from, obj.command, { result: 'Login successful! Adapter is now connected.' }, obj.callback);
      } catch (error) {
        this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
      }
    } else if (obj.command === 'testConnection') {
      try {
        const msg = obj.message || {};
        const apiKey = msg.vccapikey || this.config.vccapikey;
        const res = await this.requestClient({
          method: 'get',
          url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles',
          headers: {
            accept: 'application/json',
            'vcc-api-key': apiKey,
            Authorization: 'Bearer ' + this.session.access_token,
          },
        });
        const count = (res.data.data || []).length;
        this.sendTo(obj.from, obj.command, { result: `Connection OK! Found ${count} vehicle(s).` }, obj.callback);
      } catch (error) {
        this.sendTo(obj.from, obj.command, { error: 'Connection failed: ' + error.message }, obj.callback);
      }
    } else if (obj.command === 'getVehicleInfo') {
      try {
        const lines = [];
        for (const vin of this.vinArray) {
          const res = await this.apiRequest({
            method: 'get',
            url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + vin,
            headers: { accept: 'application/json', 'vcc-api-key': this.config.vccapikey, Authorization: 'Bearer ' + this.session.access_token },
          });
          const d = res.data.data || {};
          lines.push(`VIN: ${vin}`);
          if (d.descriptions) {
            lines.push(`Model: ${d.descriptions.model || '?'} (${d.modelYear || '?'})`);
            lines.push(`Color: ${d.descriptions.colour || '?'}`);
          }
          if (d.fuelType) lines.push(`Fuel: ${d.fuelType}`);
          if (d.externalColour) lines.push(`Exterior: ${d.externalColour}`);
        }
        this.sendTo(obj.from, obj.command, { result: lines.join('\n') || 'No vehicles found' }, obj.callback);
      } catch (error) {
        this.sendTo(obj.from, obj.command, { error: error.message }, obj.callback);
      }
    }
  }

  async getDeviceList() {
    await this.apiRequest({
      method: 'get',
      url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles',
      headers: {
        accept: 'application/json',
        'vcc-api-key': this.config.vccapikey,
        Authorization: 'Bearer ' + this.session.access_token,
      },
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        const vehicles = res.data.data || [];
        this.log.info(`Found ${vehicles.length} vehicles`);
        this.vinArray = vehicles.map((device) => device.vin);
        for (const device of vehicles) {
          this.log.info(JSON.stringify(device));
          const id = device.vin;

          await this.setObjectNotExistsAsync(id, {
            type: 'device',
            common: {
              name: id,
            },
            native: {},
          });
          await this.setObjectNotExistsAsync(id + '.remote', {
            type: 'channel',
            common: {
              name: 'Remote Controls',
            },
            native: {},
          });
          await this.setObjectNotExistsAsync(id + '.status', {
            type: 'channel',
            common: {
              name: 'Status of the car via Connected Vehicle API',
            },
            native: {},
          });

          //added for including location position
          await this.setObjectNotExistsAsync(id + '.location', {
            type: 'channel',
            common: {
              name: 'Location of the car via Connected Vehicle API',
            },
            native: {},
          });
          // end

          await this.setObjectNotExistsAsync(id + '.lastUpdate', {
            type: 'state',
            common: { name: 'Last successful data update', type: 'string', role: 'date', write: false, read: true },
            native: {},
          });

          await this.setObjectNotExistsAsync(id + '.remote.lastCommandStatus', {
            type: 'state',
            common: { name: 'Last command status', type: 'string', role: 'json', write: false, read: true },
            native: {},
          });

          const remoteArray = [{ command: 'refresh', name: 'Refresh all data' }];
          await this.apiRequest({
            method: 'get',
            url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + id + '/commands',
            headers: {
              accept: 'application/json',
              'vcc-api-key': this.config.vccapikey,
              Authorization: 'Bearer ' + this.session.access_token,
            },
          })
            .then(async (res) => {
              this.log.debug(JSON.stringify(res.data));
              for (const command of res.data.data) {
                remoteArray.push({
                  command: command.command.toLowerCase().replace(/_/g, '-'),
                  name: command.command.toLowerCase(),
                });
              }
            })
            .catch((error) => {
              this.log.error('get command list failed');
              this.log.error(error);
              error.response && this.log.error(JSON.stringify(error.response.data));
            });
          for (const remote of remoteArray) {
            await this.setObjectNotExistsAsync(id + '.remote.' + remote.command, {
              type: 'state',
              common: {
                name: remote.name || '',
                type: 'boolean',
                role: 'button',
                def: false,
                write: true,
                read: false,
              },
              native: {},
            });
          }
          this.json2iob.parse(id, device, { forceIndex: true });

          // Fetch vehicle details
          await this.apiRequest({
            method: 'get',
            url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + id,
            headers: {
              accept: 'application/json',
              'vcc-api-key': this.config.vccapikey,
              Authorization: 'Bearer ' + this.session.access_token,
            },
          })
            .then(async (res) => {
              this.log.debug(JSON.stringify(res.data));
              this.json2iob.parse(id + '.details', res.data.data, { forceIndex: true });
            })
            .catch((error) => {
              this.log.warn('get vehicle details failed: ' + (error.response ? error.response.status : error.message));
            });
        }
      })
      .catch((error) => {
        this.log.error(error);
        this.log.error('get device list failed');
        if(error.message.includes('Invalid character') && error.message.includes('vcc-api-key')) {
          this.log.error('This likely means your API key is invalid. Please reenter your API key.');
        }
        if(error.response) {
          this.log.error(JSON.stringify(error.response.data));
        }
      });
  }
  async updateDevice(singleVin) {
    if (!this.session.access_token) {
      this.log.warn('Not logged in to Volvo ID, skipping data update. Please log in via the adapter settings.');
      return;
    }
    const vins = singleVin ? [singleVin] : this.vinArray.slice();
    let unauthorized = false;
    const unlinkedVins = [];
    const isUnauthorized = (error) => error.response && error.response.status === 401;
    // Vehicle removed from the Volvo ID (e.g. car replaced): 403 on every endpoint
    const isUnlinked = (error) =>
      !!(error.response && error.response.status === 403 && /No relationship|RELATION_NOT_FOUND|No user relation/i.test(JSON.stringify(error.response.data)));
    for (const vin of vins) {
      let unlinked = false;
      const endpoints = [
        'engine',
        'windows',
        'diagnostics',
        'brakes',
        'doors',
        'engine-status',
        'fuel',
        'odometer',
        'statistics',
        'tyres',
        'warnings',
      ];
      for (const endpoint of endpoints) {
        await this.apiRequest({
          method: 'get',
          url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + vin + '/' + endpoint,
          headers: {
            accept: 'application/json, */*',
            'vcc-api-key': this.config.vccapikey,
            Authorization: 'Bearer ' + this.session.access_token,
          },
        })
          .then(async (res) => {
            if( res){
              this.log.debug(JSON.stringify(res.data));
              this.json2iob.parse(vin + '.status.' + endpoint, res.data.data, { forceIndex: true });
            }
          })
          .catch((error) => {
            if (isUnauthorized(error)) {
              unauthorized = true;
            } else if (isUnlinked(error)) {
              unlinked = true;
            } else if (error.response && error.response.status === 404) {
              this.log.debug(`Endpoint ${endpoint} not available for this vehicle`);
            } else {
              this.log.error(`Error: ${endpoint} failed`);
              this.log.error(error);
              error.response && this.log.error(JSON.stringify(error.response.data));
            }
          });
        if (unauthorized || unlinked) break;
      }
      if (unauthorized) break;
      if (unlinked) {
        unlinkedVins.push(vin);
        continue;
      }
      // added for including location position
      await this.apiRequest({
        method: 'get',
        url: 'https://api.volvocars.com/location/v1/vehicles/' + vin + '/location',
        headers: {
          accept: 'application/json',
          'vcc-api-key': this.config.vccapikey,
          Authorization: 'Bearer ' + this.session.access_token,
        },
      })
        .then(async (res) => {
          if(res){
            this.log.debug(JSON.stringify(res.data));
            this.json2iob.parse(vin + '.location', res.data.data, { forceIndex: true });
          }
        })
        .catch((error) => {
          if (isUnauthorized(error)) {
            unauthorized = true;
          } else if (error.response && error.response.status === 404) {
            this.log.debug('Location not available (GPS may be off or no location data yet)');
          } else {
            this.log.error('failed to get location');
            this.log.error(error);
            error.response && this.log.error(JSON.stringify(error.response.data));
          }
        });

      // Energy API v2 - recharge/battery state
      await this.apiRequest({
        method: 'get',
        url: 'https://api.volvocars.com/energy/v2/vehicles/' + vin + '/state',
        headers: {
          accept: 'application/json',
          'vcc-api-key': this.config.vccapikey,
          Authorization: 'Bearer ' + this.session.access_token,
        },
      })
        .then(async (res) => {
          if(res){
            this.log.debug(JSON.stringify(res.data));
            this.json2iob.parse(vin + '.energy', res.data, { forceIndex: true });
          }
        })
        .catch((error) => {
          if (isUnauthorized(error)) {
            unauthorized = true;
          } else if (error.response && error.response.status === 404) {
            this.log.debug('Energy data not available (vehicle may not support energy API)');
          } else {
            this.log.error('failed to get energy state');
            this.log.error(error);
            error.response && this.log.error(JSON.stringify(error.response.data));
          }
        });
      if (unauthorized) break;

      await this.setStateAsync(vin + '.lastUpdate', new Date().toISOString(), true);
    }
    if (unauthorized) {
      await this._handleUnauthorized();
      return;
    }
    if (unlinkedVins.length) {
      await this._handleUnlinkedVehicles(unlinkedVins);
    }
    if (!singleVin) {
      await this.updateWallboxes();
    }
  }

  /**
   * Create the objects of the wallboxes configured by EVSE ID. Without configured IDs nothing is requested.
   */
  async _setupWallboxes() {
    this.wallboxes.clear();
    for (const evseId of parseWallboxIds(this.config.wallboxIds)) {
      const objId = wallboxObjectId(evseId, this.FORBIDDEN_CHARS);
      this.wallboxes.set(objId, evseId);
      const base = 'wallbox.' + objId;
      await this.setObjectNotExistsAsync('wallbox', { type: 'folder', common: { name: 'Volvo wallboxes' }, native: {} });
      await this.setObjectNotExistsAsync(base, { type: 'device', common: { name: evseId }, native: { evseId } });
      await this.setObjectNotExistsAsync(base + '.remote', { type: 'channel', common: { name: 'Remote Controls' }, native: {} });
      await this.setObjectNotExistsAsync(base + '.chargingSessions', {
        type: 'channel',
        common: { name: `Charging sessions of the last ${WALLBOX_SESSION_DAYS} days` },
        native: {},
      });
      const states = {
        'remote.start': { name: 'Start charging', type: 'boolean', role: 'button', read: false, write: true, def: false },
        'remote.pause': { name: 'Pause charging', type: 'boolean', role: 'button', read: false, write: true, def: false },
        'remote.refresh': { name: 'Refresh wallbox data', type: 'boolean', role: 'button', read: false, write: true, def: false },
        'remote.chargingAmpLimit': { name: 'Charging current limit', type: 'number', role: 'level.current', unit: 'A', read: true, write: true },
        'remote.dischargingAmpLimit': { name: 'Discharging current limit', type: 'number', role: 'level.current', unit: 'A', read: true, write: true },
        'remote.lastCommandStatus': { name: 'Last command status', type: 'string', role: 'json', read: true, write: false },
        'chargingSessions.count': { name: 'Number of charging sessions', type: 'number', role: 'value', read: true, write: false },
        'chargingSessions.totalEnergy': { name: 'Charged energy of all sessions', type: 'number', role: 'value.energy', read: true, write: false },
        'chargingSessions.json': { name: 'Charging sessions (JSON)', type: 'string', role: 'json', read: true, write: false },
        lastUpdate: { name: 'Last successful data update', type: 'string', role: 'date', read: true, write: false },
      };
      for (const [id, common] of Object.entries(states)) {
        // @ts-ignore common is a valid state definition
        await this.setObjectNotExistsAsync(base + '.' + id, { type: 'state', common, native: {} });
      }
    }
    if (this.wallboxes.size) {
      this.log.info(`Wallbox(es) configured: ${[...this.wallboxes.values()].join(', ')}`);
    }
  }

  /**
   * Request to the Energy Device API, with a fresh config per retry.
   */
  _wallboxRequest(method, path, params) {
    return this.apiRequest(() => ({
      method,
      url: WALLBOX_API + path,
      params,
      headers: {
        accept: 'application/json',
        'vcc-api-key': this.config.vccapikey,
        Authorization: 'Bearer ' + this.session.access_token,
      },
    }));
  }

  /**
   * Fetch info and recent charging sessions of all configured wallboxes (or one).
   */
  async updateWallboxes(onlyObjId) {
    for (const [objId, evseId] of this.wallboxes) {
      if (onlyObjId && objId !== onlyObjId) continue;
      const base = 'wallbox.' + objId;
      const path = '/wallbox/' + encodeURIComponent(evseId);
      let ok = true;
      try {
        const res = await this._wallboxRequest('get', path);
        this.log.debug(JSON.stringify(res.data));
        await this.json2iob.parse(base + '.info', res.data, { forceIndex: true });
      } catch (error) {
        ok = false;
        this._wallboxProblem(evseId, 'info', error);
      }
      try {
        const res = await this._wallboxRequest('get', path + '/chargingsessions', sessionWindow(Date.now(), WALLBOX_SESSION_DAYS));
        this.log.debug(JSON.stringify(res.data));
        const summary = summarizeSessions(res.data);
        await this.setStateAsync(base + '.chargingSessions.count', summary.count, true);
        await this.setStateAsync(base + '.chargingSessions.totalEnergy', summary.totalEnergy, true);
        await this.setStateAsync(base + '.chargingSessions.json', JSON.stringify(res.data || []), true);
        if (summary.last) {
          await this.json2iob.parse(base + '.chargingSessions.last', summary.last, { forceIndex: true });
        }
      } catch (error) {
        ok = false;
        this._wallboxProblem(evseId, 'charging sessions', error);
      }
      if (ok) {
        this._clearWallboxWarnings(evseId);
        await this.setStateAsync(base + '.lastUpdate', new Date().toISOString(), true);
      }
    }
  }

  /**
   * Log a wallbox problem once (then only at debug level) instead of on every update cycle.
   */
  _wallboxProblem(evseId, operation, error) {
    const status = error.response && error.response.status;
    const data = error.response && error.response.data;
    let message;
    if (status === 404) {
      message = `Wallbox ${evseId} not found. Please check the EVSE ID in the adapter settings.`;
    } else if (status === 403) {
      message =
        `No access to wallbox ${evseId}. If you added the wallbox after your last login, log in again once ` +
        '("Start Login (Send OTP)") so the adapter gets the wallbox permissions. Otherwise the wallbox is not linked to your Volvo ID.';
    } else if (status === 401) {
      this.log.debug(`Wallbox ${evseId} ${operation}: access token rejected`);
      return;
    } else {
      message = `Wallbox ${evseId} ${operation} failed: ${status || error.message}${data ? ' ' + JSON.stringify(data) : ''}`;
    }
    const key = evseId + '|' + (status || error.message);
    if (this.wallboxWarnings.has(key)) {
      this.log.debug(message);
      return;
    }
    this.wallboxWarnings.add(key);
    this.log.warn(message);
  }

  _clearWallboxWarnings(evseId) {
    for (const key of this.wallboxWarnings) {
      if (key.startsWith(evseId + '|')) this.wallboxWarnings.delete(key);
    }
  }

  /**
   * Button or limit written under wallbox.<id>.remote.
   */
  async _handleWallboxCommand(id, state) {
    const [objId, channel, command] = id.split('.').slice(3);
    const evseId = this.wallboxes.get(objId);
    if (!evseId || channel !== 'remote') return;
    const base = 'wallbox.' + objId;
    const path = '/wallbox/' + encodeURIComponent(evseId);

    if (command === 'refresh') {
      if (state.val) await this.updateWallboxes(objId);
      await this.setStateAsync(id, false, true);
      return;
    }
    let request;
    if (command === 'start' || command === 'pause') {
      if (!state.val) return;
      request = ['post', path + '/' + command];
    } else if (command === 'chargingAmpLimit' || command === 'dischargingAmpLimit') {
      const limit = Number(state.val);
      if (!Number.isFinite(limit) || limit < 0) {
        this.log.warn(`Invalid ${command} for wallbox ${evseId}: ${state.val}`);
        return;
      }
      request = ['post', path + (command === 'chargingAmpLimit' ? '/setChargingAmpLimit' : '/setDischargingAmpLimit'), { limit }];
    } else {
      return;
    }

    this.log.info(`Executing wallbox command ${command} for ${evseId}`);
    let status;
    try {
      const res = await this._wallboxRequest(request[0], request[1], request[2]);
      status = { command, success: true, status: res.status, response: res.data || null, time: new Date().toISOString() };
      this.log.info(`Wallbox command ${command} accepted (${res.status})`);
      if (request[2]) await this.setStateAsync(id, Number(state.val), true);
    } catch (error) {
      const data = error.response && error.response.data;
      status = { command, success: false, status: error.response && error.response.status, error: data || error.message, time: new Date().toISOString() };
      // 409/422 carry a domain error, e.g. WALLBOX_OFFLINE or WALLBOX_IN_COOLDOWN
      const reason = data && data.code ? `${data.code}${data.message ? ' - ' + data.message : ''}` : status.status || error.message;
      this.log.warn(`Wallbox command ${command} for ${evseId} failed: ${reason}`);
    }
    await this.setStateAsync(base + '.remote.lastCommandStatus', JSON.stringify(status), true);
    if (command === 'start' || command === 'pause') {
      await this.setStateAsync(id, false, true);
    }
  }

  /**
   * Vehicles no longer linked to the Volvo ID: reload the vehicle list once instead of
   * logging 403 errors for every endpoint until the adapter is restarted.
   */
  async _handleUnlinkedVehicles(vins) {
    const previous = this.vinArray.slice();
    this.log.warn(
      `Vehicle ${vins.join(', ')} is no longer linked to your Volvo ID, reloading the vehicle list. ` +
        `Its data points are kept, you can delete them manually (${vins.map((vin) => this.namespace + '.' + vin).join(', ')}).`,
    );
    await this.getDeviceList();
    this.vinArray = this.vinArray.filter((vin) => !vins.includes(vin));
    const added = this.vinArray.filter((vin) => !previous.includes(vin));
    if (!this.vinArray.length) {
      this.log.warn('No vehicle is linked to your Volvo ID anymore.');
    }
    for (const vin of added) {
      await this.updateDevice(vin);
    }
  }
  async refreshToken() {
    if (!this.session.refresh_token) {
      this.log.error('No refresh token available, trying stored token...');
      const storedTokenState = await this.getStateAsync('auth.refreshToken');
      if (storedTokenState && storedTokenState.val) {
        this.session.refresh_token = storedTokenState.val;
      } else {
        this.log.error('No stored refresh token found. Please re-login via adapter settings.');
        this.setState('info.connection', false, true);
        return;
      }
    }
    if (!this.dpopKey) {
      this.dpopKey = await this._loadDpopKey();
      if (!this.dpopKey) {
        await this._handleSessionExpired();
        return;
      }
    }
    const currentRefreshToken = this.session.refresh_token;
    // Factory: every retry needs a fresh DPoP proof
    await this.apiRequest(() => this._refreshTokenConfig(currentRefreshToken))
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        this.log.debug('Token refresh successful');
        // Volvo rotates the refresh token, keep the old one only if none is returned
        if (!res.data.refresh_token) {
          res.data.refresh_token = currentRefreshToken;
        }
        this.session = res.data;
        await this._persistTokens();
        this.setState('info.connection', true, true);
      })
      .catch(async (error) => {
        // invalid_grant = session ended for good (e.g. no refresh for 90 days, password change) — retrying won't help
        if (error.response && error.response.data && error.response.data.error === 'invalid_grant') {
          await this._handleSessionExpired();
          return;
        }
        if (this._isClientRejected(error)) {
          this.log.error(CLIENT_REJECTED_MESSAGE);
          this._pauseUpdates();
          return;
        }
        this.log.error('Token refresh failed: ' + (error.message || error));
        if (error.response) {
          this.log.error(JSON.stringify(error.response.data));
        }
        this.setState('info.connection', false, true);
      });
  }

  /**
   * Refresh token was rejected permanently. Stop polling and wait for a new OTP login
   * instead of logging the same 401 errors on every update cycle.
   */
  async _handleSessionExpired() {
    const loginTs = await this._getLoginTimestamp();
    const age = loginTs ? ` Last OTP login was ${((Date.now() - loginTs) / DAY_MS).toFixed(1)} days ago.` : '';
    this.log.error(
      'Volvo session expired: the refresh token is no longer valid (session ended or revoked by Volvo).' + age + ' ' +
        'Data updates are paused. Please log in again in the adapter settings ("Start login" and enter the OTP from the email).',
    );
    this._pauseUpdates();
    // Drop the dead token so a restart goes straight to the OTP flow
    await this.setStateAsync('auth.refreshToken', '', true);
    await this.setStateAsync('auth.loginTimestamp', 0, true);
  }

  /**
   * Stop polling and token refresh, keep the adapter alive until the next login.
   */
  _pauseUpdates() {
    this.updateInterval && this.clearInterval(this.updateInterval);
    this.refreshTokenInterval && this.clearInterval(this.refreshTokenInterval);
    this.updateInterval = null;
    this.refreshTokenInterval = null;
    this.session = {};
    this.setState('info.connection', false, true);
    if (!this.keepAliveInterval) {
      this.keepAliveInterval = this.setInterval(() => {
        this.log.debug('Waiting for login...');
      }, 60000);
    }
  }

  _isClientRejected(error) {
    return !!(error && error.response && error.response.data && error.response.data.error === 'invalid_client');
  }

  /**
   * Access token was rejected (401). Skip the current cycle and try to get a new one right away.
   */
  async _handleUnauthorized() {
    this.log.warn('Volvo API rejected the access token (401). Skipping this update and refreshing the token.');
    await this.refreshToken();
  }

  /**
   * Poll command status with retries and auto-refresh relevant data on completion.
   */
  async pollCommandStatus(vin, command, asyncHref) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise(resolve => this.setTimeout(resolve, 3000));
      try {
        const res = await this.apiRequest({
          method: 'get',
          url: asyncHref,
          headers: {
            'content-type': 'application/json',
            'vcc-api-key': this.config.vccapikey,
            Authorization: 'Bearer ' + this.session.access_token,
          },
        });
        const status = res.data?.invokeStatus || res.data?.status || 'UNKNOWN';
        this.log.info(`Command ${command} status (attempt ${attempt + 1}): ${status}`);
        await this.setStateAsync(vin + '.remote.lastCommandStatus', JSON.stringify({ command, status, time: new Date().toISOString() }), true);
        if (status === 'COMPLETED' || status === 'RUNNING') {
          await this.autoRefreshAfterCommand(vin, command);
          return;
        }
      } catch (error) {
        this.log.warn(`Command ${command} status poll failed: ${error.message}`);
      }
    }
  }

  /**
   * After a command completes, refresh the relevant data endpoints.
   */
  async autoRefreshAfterCommand(vin, command) {
    const endpointMap = {
      'lock': ['doors'],
      'unlock': ['doors'],
      'climatization-start': ['engine-status'],
      'climatization-stop': ['engine-status'],
    };
    const endpoints = endpointMap[command] || [];
    for (const endpoint of endpoints) {
      await this.apiRequest({
        method: 'get',
        url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + vin + '/' + endpoint,
        headers: {
          accept: 'application/json, */*',
          'vcc-api-key': this.config.vccapikey,
          Authorization: 'Bearer ' + this.session.access_token,
        },
      })
        .then(async (res) => {
          this.log.debug(JSON.stringify(res.data));
          this.json2iob.parse(vin + '.status.' + endpoint, res.data.data, { forceIndex: true });
        })
        .catch((error) => {
          this.log.error('Auto-refresh ' + endpoint + ' failed');
          this.log.error(error);
          error.response && this.log.error(JSON.stringify(error.response.data));
        });
    }
    await this.setStateAsync(vin + '.lastUpdate', new Date().toISOString(), true);
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   * @param {() => void} callback
   */
  onUnload(callback) {
    try {
      this.isStopping = true;
      this.log.info('cleaned everything up...');
      this.updateInterval && clearInterval(this.updateInterval);
      this.refreshTokenInterval && clearInterval(this.refreshTokenInterval);
      this.keepAliveInterval && clearInterval(this.keepAliveInterval);
      this.timeout && clearTimeout(this.timeout);
      callback();
    } catch (_e) {
      callback();
    }
  }
  /**
   * Is called if a subscribed state changes
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    if (state && !state.ack && id.startsWith(this.namespace + '.wallbox.')) {
      // Limits may legitimately be 0, so this runs before the truthy check below
      await this._handleWallboxCommand(id, state);
      return;
    }
    if (state) {
      if (!state.ack && state.val) {
        const vin = id.split('.')[2];
        const command = id.split('.')[4];

        // Handle refresh: re-fetch all data instead of sending API command
        if (command === 'refresh') {
          this.log.info('Manual refresh triggered for VIN ' + vin);
          await this.updateDevice(vin);
          await this.setStateAsync(id, false, true);
          return;
        }

        this.log.info('Executing remote command: ' + command + ' for VIN ' + vin);
        const response = await this.apiRequest({
          method: 'post',
          url: 'https://api.volvocars.com/connected-vehicle/v2/vehicles/' + vin + '/commands/' + command,
          headers: {
            'content-type': 'application/json',
            'vcc-api-key': this.config.vccapikey,
            Authorization: 'Bearer ' + this.session.access_token,
          },
          // Volvo answers 415 to commands without a JSON body; engine-start needs a runtime (0-15 min)
          data: command === 'engine-start' ? { runtimeMinutes: 15 } : {},
        })
          .then(async (res) => {
            this.log.info('Command ' + command + ' response: ' + JSON.stringify(res.data));
            return res.data;
          })
          .catch((error) => {
            this.log.error('Command ' + command + ' failed: ' + error);
            error.response && this.log.error(JSON.stringify(error.response.data));
          });

        // Reset button state
        await this.setStateAsync(id, false, true);

        const asyncData = response && (response.async || (response.data && response.data.async));
        if (asyncData && asyncData.href) {
          this.pollCommandStatus(vin, command, asyncData.href);
        }
      }
    }
  }
}

// @ts-ignore parent is a valid property on module
if (module.parent) {
  // Export the constructor in compact mode
  /**
   * @param {Partial<ioBroker.AdapterOptions>} [options={}]
   */
  module.exports = (options) => new Volvo(options);
} else {
  // otherwise start the instance directly
  new Volvo();
}
