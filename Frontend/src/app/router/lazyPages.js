import { lazy } from 'react';

// Public Marketing & Legal Pages (Lazy loaded)
export const LandingPage = lazy(() => import('../../pages/LandingPage'));
export const LoginPage = lazy(() => import('../../pages/LoginPage'));
export const SignupPage = lazy(() => import('../../pages/SignupPage'));
export const OtpPage = lazy(() => import('../../pages/OtpPage'));
export const PrivacyPage = lazy(() => import('../../pages/PrivacyPage'));
export const TermsPage = lazy(() => import('../../pages/TermsPage'));

// Protected Business & Compliance Pages (Lazy loaded)
export const DashboardPage = lazy(() => import('../../pages/DashboardPage'));
export const CfoDashboardPage = lazy(() => import('../../pages/CfoDashboardPage'));
export const TaxpayerSearchPage = lazy(() => import('../../pages/TaxpayerSearchPage'));
export const CustomersPage = lazy(() => import('../../pages/CustomersPage'));
export const ItemsPage = lazy(() => import('../../pages/ItemsPage'));
export const InvoicesPage = lazy(() => import('../../pages/InvoicesPage'));
export const CreditNotesPage = lazy(() => import('../../pages/CreditNotesPage'));
export const BillsPage = lazy(() => import('../../pages/BillsPage'));
export const ExpensesPage = lazy(() => import('../../pages/ExpensesPage'));
export const GstReturnHubPage = lazy(() => import('../../pages/GstReturnHubPage'));
export const GstEcoPage = lazy(() => import('../../pages/GstEcoPage'));
export const ReturnSummaryPage = lazy(() => import('../../pages/ReturnSummaryPage'));
export const FilingHistoryPage = lazy(() => import('../../pages/FilingHistoryPage'));
export const ReturnDetailPage = lazy(() => import('../../pages/ReturnDetailPage'));
export const NoticesPage = lazy(() => import('../../pages/NoticesPage'));
export const ExcelImportPage = lazy(() => import('../../pages/ExcelImportPage'));
export const ReportsPage = lazy(() => import('../../pages/ReportsPage'));
export const SettingsPage = lazy(() => import('../../pages/SettingsPage'));
export const PricingPage = lazy(() => import('../../pages/PricingPage'));
export const SuperAdminPage = lazy(() => import('../../pages/SuperAdminPage'));
export const NotFoundPage = lazy(() => import('../../pages/NotFoundPage'));

