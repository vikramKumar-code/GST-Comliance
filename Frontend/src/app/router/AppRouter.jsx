import { Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import ProtectedRoute from '../../components/guards/ProtectedRoute';
import Layout from '../../components/Layout';
import ErrorBoundary from '../../components/common/ErrorBoundary';
import Loader from '../../components/common/Loader';
import {
  publicRoutes,
  protectedRoutes,
  redirectRoutes,
  fallbackRoute,
} from './routeConfig';

function RouteFallback() {
  return (
    <div className="min-h-[50vh] flex items-center justify-center p-8">
      <Loader message="Loading view..." />
    </div>
  );
}

/**
 * Keeps Layout (Sidebar + Header) persistently mounted while lazily suspending/catching route pages.
 */
export default function AppRouter() {
  return (
    <Routes>
      {/* Public Marketing & Legal Pages */}
      {publicRoutes.map(({ path, element }) => (
        <Route
          key={path}
          path={path}
          element={<Suspense fallback={<RouteFallback />}>{element}</Suspense>}
        />
      ))}

      {/* Protected Business & Compliance Routes */}
      {protectedRoutes.map(({ path, element }) => (
        <Route
          key={path}
          path={path}
          element={
            <ProtectedRoute>
              <Layout>
                <ErrorBoundary key={path}>
                  <Suspense fallback={<RouteFallback />}>{element}</Suspense>
                </ErrorBoundary>
              </Layout>
            </ProtectedRoute>
          }
        />
      ))}

      {/* Backward Compatibility Redirects */}
      {redirectRoutes.map(({ path, to }) => (
        <Route
          key={path}
          path={path}
          element={<Navigate to={to} replace />}
        />
      ))}

      {/* 404 Catch-All */}
      <Route
        path={fallbackRoute.path}
        element={
          <Suspense fallback={<RouteFallback />}>
            {fallbackRoute.element}
          </Suspense>
        }
      />
    </Routes>
  );
}
