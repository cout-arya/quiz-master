import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { API_BASE, getToken } from '../lib/api';
import SocketContext from './socketContextObject';

export const SocketProvider = ({ children }) => {
    // Create the connection once per app mount. Host-only events also carry a
    // fresh JWT in their payload, so a socket created before login still works.
    // `undefined` (rather than '') makes socket.io default to the current origin.
    const [socket] = useState(() => io(API_BASE || undefined, {
        autoConnect: true,
        auth: { token: getToken() || '' },
        transports: ['websocket', 'polling'],
    }));

    useEffect(() => () => socket.close(), [socket]);

    return (
        <SocketContext.Provider value={socket}>
            {children}
        </SocketContext.Provider>
    );
};
