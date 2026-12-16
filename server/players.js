/**
 * The seated players. One list, read by the database seed (scripts/init-db.js),
 * the video token lookup (server/jwt-config.js) and the token tool
 * (scripts/jaas-tokens.js). Adding a player here is the only code change needed;
 * they also need a JWT_<USER_NAME> token for video.
 */
const PLAYERS = [
    { display_name: 'Gary', user_name: 'gary' },
    { display_name: 'Neave', user_name: 'neave' },
    { display_name: 'Harish', user_name: 'harish' },
    { display_name: 'Chris', user_name: 'chris' },
    { display_name: 'Tony', user_name: 'tony' },
    { display_name: 'Seymour', user_name: 'seymour' },
    { display_name: 'Kerwin', user_name: 'kerwin' },
    { display_name: 'Wayne', user_name: 'wayne' },
    { display_name: 'Dee', user_name: 'dee' },
    { display_name: 'Lorenzo', user_name: 'lorenzo' },
    { display_name: 'JB', user_name: 'jb' },
    { display_name: 'Evan', user_name: 'evan' }
];

/** Name of the env var holding a player's 8x8 JaaS token, e.g. JWT_GARY */
function jwtEnvName(userName) {
    return `JWT_${userName.toUpperCase()}`;
}

const COMMUNITY_JWT_ENV = 'JWT_COMMUNITY';

module.exports = { PLAYERS, jwtEnvName, COMMUNITY_JWT_ENV };
