// The app is always served from the same origin as the API:
// - dev: Vite proxies /api and /socket.io to the Express server (see vite.config.js)
// - prod: nginx proxies /api and /socket.io to the server container
// Keeping the base empty avoids baking localhost into production bundles.
export const API_BASE = import.meta.env.VITE_API_URL || '';

export function apiUrl(path) {
    return `${API_BASE}${path}`;
}

export function getToken() {
    return localStorage.getItem('token');
}

export function authHeaders(extra = {}) {
    const token = getToken();
    return {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extra,
    };
}

export function jsonAuthHeaders() {
    return authHeaders({ 'Content-Type': 'application/json' });
}

/**
 * Authenticated fetch that logs the host out on an expired/invalid token.
 */
export async function authFetch(path, options = {}) {
    const res = await fetch(apiUrl(path), {
        ...options,
        headers: authHeaders(options.headers),
    });

    if (res.status === 401) {
        localStorage.removeItem('token');
        if (!window.location.pathname.startsWith('/host/login')) {
            window.location.assign('/host/login');
        }
    }

    return res;
}

/**
 * Trigger a browser download for a binary response (PDF/XLSX).
 */
export async function downloadBlob(res, fallbackName) {
    if (!res.ok) {
        let message = 'Download failed';
        try {
            const data = await res.json();
            message = data.message || message;
        } catch {
            // Response was not JSON.
        }
        throw new Error(message);
    }

    const blob = await res.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
}
