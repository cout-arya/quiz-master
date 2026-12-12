/**
 * In-memory registry of live games.
 *
 * Kept in its own module (instead of inside the socket bootstrap) so REST
 * routes can read the authoritative player state when a session is ended or
 * exported. A single-process deployment is assumed; swap this for Redis if the
 * server is ever scaled horizontally.
 */
const games = new Map();

function getGame(pin) {
    return games.get(String(pin));
}

function removeGame(pin) {
    const game = games.get(String(pin));
    if (game?.timer) {
        clearTimeout(game.timer);
    }
    games.delete(String(pin));
}

module.exports = { games, getGame, removeGame };
