import { createContext } from 'react';

/**
 * Isolated React Context instance so Vite Fast Refresh / HMR edits
 * in API clients, pages, or AuthContext.jsx never recreate the context object.
 */
const AuthContext = createContext(null);

export default AuthContext;

