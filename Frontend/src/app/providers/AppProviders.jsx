import ErrorBoundary from '../../components/common/ErrorBoundary';
import { AuthProvider } from '../../context/AuthContext';
import { ToastProvider } from '../../components/ui/Toast';

/**
 * Clean composable AppProviders wrapper
 */
export default function AppProviders({ children }) {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <ToastProvider>
          {children}
        </ToastProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}
