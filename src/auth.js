import { deleteCookie, getCookie, setCookie } from './cookies';

const CLIENT_ID = import.meta.env.VITE_SPOTIFY_CLIENT_ID;
const REDIRECT_URI = 'http://127.0.0.1:5173/callback';
const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ');

const COOKIE_ACCESS = 'atmos_spotify_access';
const COOKIE_REFRESH = 'atmos_spotify_refresh';
const COOKIE_EXPIRES = 'atmos_spotify_expires';
const COOKIE_VERIFIER = 'atmos_code_verifier';

function generateRandomString(length) {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const values = crypto.getRandomValues(new Uint8Array(length));
  return values.reduce((acc, x) => acc + possible[x % possible.length], '');
}

async function sha256(plain) {
  const data = new TextEncoder().encode(plain);
  return window.crypto.subtle.digest('SHA-256', data);
}

function base64encode(input) {
  return btoa(String.fromCharCode(...new Uint8Array(input)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function saveTokenBundle(data) {
  if (!data?.access_token) return null;

  const expiresInSec = Number(data.expires_in || 3600);
  const expiresAt = Date.now() + Math.max(60, expiresInSec - 120) * 1000;

  setCookie(COOKIE_ACCESS, data.access_token, expiresInSec / 86400);
  setCookie(COOKIE_EXPIRES, String(expiresAt), 30);

  if (data.refresh_token) {
    setCookie(COOKIE_REFRESH, data.refresh_token, 60);
  }

  return data.access_token;
}

export function clearSpotifySession() {
  deleteCookie(COOKIE_ACCESS);
  deleteCookie(COOKIE_REFRESH);
  deleteCookie(COOKIE_EXPIRES);
  deleteCookie(COOKIE_VERIFIER);
  window.localStorage.removeItem('access_token');
  window.localStorage.removeItem('code_verifier');
}

export async function redirectToSpotifyAuth() {
  const codeVerifier = generateRandomString(64);
  const hashed = await sha256(codeVerifier);
  const codeChallenge = base64encode(hashed);

  setCookie(COOKIE_VERIFIER, codeVerifier, 1);
  window.localStorage.setItem('code_verifier', codeVerifier);

  const authUrl = new URL('https://accounts.spotify.com/authorize');
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: codeChallenge,
    redirect_uri: REDIRECT_URI,
  }).toString();

  window.location.href = authUrl.toString();
}

export async function getAccessToken(code) {
  const codeVerifier =
    getCookie(COOKIE_VERIFIER) || window.localStorage.getItem('code_verifier');

  const response = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier || '',
    }),
  });

  const data = await response.json();
  if (!response.ok || !data.access_token) {
    console.error('Spotify token exchange failed:', data);
    return null;
  }

  deleteCookie(COOKIE_VERIFIER);
  return saveTokenBundle(data);
}

export async function refreshSpotifyToken() {
  const refreshToken = getCookie(COOKIE_REFRESH);
  if (!refreshToken) return null;

  try {
    const response = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.access_token) {
      console.warn('Spotify token refresh failed:', data);
      clearSpotifySession();
      return null;
    }

    return saveTokenBundle(data);
  } catch (err) {
    console.error('Error refreshing Spotify token:', err);
    return null;
  }
}

export async function getValidAccessToken() {
  const savedAccess = getCookie(COOKIE_ACCESS);
  const expiresAt = Number(getCookie(COOKIE_EXPIRES) || 0);

  if (savedAccess && Date.now() < expiresAt) {
    return savedAccess;
  }

  return refreshSpotifyToken();
}