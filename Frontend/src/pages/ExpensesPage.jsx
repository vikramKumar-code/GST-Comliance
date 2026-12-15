import { Link } from 'react-router-dom';
import { CreditCard, Plus, ArrowRight } from 'lucide-react';
import { PageHeader, Card, Button } from '../components/ui';

export default function ExpensesPage() {
  return (
    <div className="space-y-4 sm:space-y-5">
      <PageHeader
        title="Direct Business Expenses"
        subtitle="Track operational expenses, fuel, rent, and utility disbursements synced with your purchase ledger."
        actions={
          <Link to="/purchases/bills?action=new" className="no-underline">
            <Button variant="primary" size="sm" leftIcon={<Plus className="w-3.5 h-3.5" />}>
              Record Expense Bill
            </Button>
          </Link>
        }
      />

      <Card className="p-6 sm:p-8 text-center max-w-2xl mx-auto">
        <div className="w-11 h-11 mx-auto mb-3.5 rounded-lg bg-brand-50 border border-brand-200 text-brand-800 flex items-center justify-center">
          <CreditCard className="w-6 h-6" />
        </div>
        <h2 className="text-base font-bold text-slate-900 mb-2">
          Track Operational Expenses
        </h2>
        <p className="text-xs text-slate-600 mb-6 max-w-md mx-auto leading-relaxed">
          All expenses recorded under Purchase Bills appear automatically in your expense ledger and contribute to GSTR-2B ITC reconciliation.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Link to="/purchases/bills?action=new" className="no-underline">
            <Button variant="primary" size="sm" leftIcon={<Plus className="w-3.5 h-3.5" />}>
              Record Expense Bill
            </Button>
          </Link>
          <Link to="/purchases/bills" className="no-underline">
            <Button variant="outline" size="sm" rightIcon={<ArrowRight className="w-3.5 h-3.5" />}>
              View All Purchase Bills &amp; Expenses
            </Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
