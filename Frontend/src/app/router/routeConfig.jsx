import {
  LandingPage,
  LoginPage,
  SignupPage,
  OtpPage,
  PrivacyPage,
  TermsPage,
  DashboardPage,
  CfoDashboardPage,
  TaxpayerSearchPage,
  CustomersPage,
  ItemsPage,
  InvoicesPage,
  CreditNotesPage,
  BillsPage,
  ExpensesPage,
  GstReturnHubPage,
  GstEcoPage,
  ReturnSummaryPage,
  FilingHistoryPage,
  ReturnDetailPage,
  NoticesPage,
  ExcelImportPage,
  ReportsPage,
  SettingsPage,
  PricingPage,
  SuperAdminPage,
  NotFoundPage,
} from './lazyPages';

/**
 * Declarative route configuration for CandidTax
 */
export const publicRoutes = [
  { path: '/', element: <LandingPage /> },
  { path: '/login', element: <LoginPage /> },
  { path: '/signup', element: <SignupPage /> },
  { path: '/register', element: <SignupPage /> },
  { path: '/otp', element: <OtpPage /> },
  { path: '/privacy', element: <PrivacyPage /> },
  { path: '/terms', element: <TermsPage /> },
];

export const protectedRoutes = [
  // Dashboard & Executive Views
  { path: '/dashboard', element: <DashboardPage /> },
  { path: '/cfo', element: <CfoDashboardPage /> },

  // Super Admin / Software Owner Platform Deck
  { path: '/admin', element: <SuperAdminPage /> },
  { path: '/super-admin', element: <SuperAdminPage /> },

  // Master Data
  { path: '/taxpayer-search', element: <TaxpayerSearchPage /> },
  { path: '/customers', element: <CustomersPage /> },
  { path: '/items', element: <ItemsPage /> },

  // Sales
  { path: '/sales/invoices', element: <InvoicesPage /> },
  { path: '/sales/credit-notes', element: <CreditNotesPage /> },

  // Purchases
  { path: '/purchases/bills', element: <BillsPage /> },
  { path: '/purchases/expenses', element: <ExpensesPage /> },

  // GST Return Main Hub (Blueprint 3-Phase Workflow)
  { path: '/returns', element: <GstReturnHubPage /> },
  { path: '/returns/gst-eco', element: <GstEcoPage /> },
  { path: '/returns/summary', element: <ReturnSummaryPage /> },
  { path: '/returns/filing-history', element: <FilingHistoryPage /> },
  { path: '/notices', element: <NoticesPage /> },
  { path: '/returns/gstr1', element: <GstReturnHubPage /> },
  { path: '/returns/gstr1/prepare', element: <GstReturnHubPage /> },
  { path: '/returns/:type', element: <ReturnDetailPage /> },

  // Ingestion, Reports & Management
  { path: '/excel-import', element: <ExcelImportPage /> },
  { path: '/reports', element: <ReportsPage /> },
  { path: '/settings', element: <SettingsPage /> },
  { path: '/pricing', element: <PricingPage /> },
];

export const redirectRoutes = [
  { path: '/invoices', to: '/sales/invoices' },
  { path: '/bills', to: '/purchases/bills' },
  { path: '/superadmin', to: '/admin' },
];

export const fallbackRoute = { path: '*', element: <NotFoundPage /> };
