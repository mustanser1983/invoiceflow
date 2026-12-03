-- 0017_billing_rls_admin_seed: subscriptions RLS, the Super Admin database role, plan seeds and
-- trials for existing businesses. Needs human review.
--
-- Plan prices and limits are PLACEHOLDERS (PRD D-12) until the business sets them.

-- One live subscription per business.
CREATE UNIQUE INDEX subscriptions_live_tenant_key ON subscriptions (tenant_id)
  WHERE status <> 'cancelled';
--> statement-breakpoint

-- ---------------------------------------------------------------- Tenant API role
GRANT SELECT ON subscription_plans, plan_features TO invoiceflow_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON subscriptions, subscription_requests TO invoiceflow_app;
--> statement-breakpoint
GRANT SELECT ON subscription_payments TO invoiceflow_app;
--> statement-breakpoint

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON subscriptions FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE subscription_payments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON subscription_payments FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint
ALTER TABLE subscription_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON subscription_requests FOR ALL TO invoiceflow_app
  USING (tenant_id = app.tenant_id()) WITH CHECK (tenant_id = app.tenant_id());
--> statement-breakpoint

-- ---------------------------------------------------------------- Super Admin role
-- The Super Admin API runs every transaction as invoiceflow_admin (separate from the tenant
-- role). It sees across tenants only where a policy below says so, and can't touch business
-- documents beyond counting invoices for plan usage.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'invoiceflow_admin') THEN
    CREATE ROLE invoiceflow_admin NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT pg_has_role(current_user, 'invoiceflow_admin', 'SET') THEN
    EXECUTE format('GRANT invoiceflow_admin TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public, app TO invoiceflow_admin;
--> statement-breakpoint
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON platform_admins, subscription_plans, subscriptions TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON plan_features TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT, INSERT ON subscription_payments TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT, UPDATE ON subscription_requests TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT ON tenants, users, tenant_memberships, user_invitations, invoices TO invoiceflow_admin;
--> statement-breakpoint
GRANT UPDATE (status) ON tenants TO invoiceflow_admin;
--> statement-breakpoint
GRANT SELECT, INSERT ON audit_logs TO invoiceflow_admin;
--> statement-breakpoint

CREATE POLICY admin_read ON tenants FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_status ON tenants FOR UPDATE TO invoiceflow_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY admin_read ON users FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_read ON tenant_memberships FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_read ON user_invitations FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_read ON invoices FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_all ON subscriptions FOR ALL TO invoiceflow_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY admin_all ON subscription_payments FOR ALL TO invoiceflow_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY admin_all ON subscription_requests FOR ALL TO invoiceflow_admin USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY admin_read ON audit_logs FOR SELECT TO invoiceflow_admin USING (true);
--> statement-breakpoint
CREATE POLICY admin_insert ON audit_logs FOR INSERT TO invoiceflow_admin WITH CHECK (actor_type IN ('super_admin', 'system'));
--> statement-breakpoint

CREATE TRIGGER subscription_plans_touch_updated_at BEFORE UPDATE ON subscription_plans
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER subscriptions_touch_updated_at BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint

-- ---------------------------------------------------------------- Plans (PLACEHOLDER prices, D-12)
INSERT INTO subscription_plans (code, plan_name, description, monthly_price, annual_price, trial_days, sort_order) VALUES
  ('trial',        'Free trial',   'Try Invoiceflow for 14 days',              0,   0,    14, 0),
  ('starter',      'Starter',      'For freelancers and very small businesses', 49,  490,  0,  1),
  ('professional', 'Professional', 'For growing businesses with a small team',  99,  990,  0,  2),
  ('enterprise',   'Enterprise',   'For larger teams',                          249, 2490, 0,  3);
--> statement-breakpoint
INSERT INTO plan_features (plan_id, feature_code, feature_limit)
SELECT p.id, f.code, f.lim FROM subscription_plans p
JOIN (VALUES
  ('trial', 'max_users', 3),           ('trial', 'max_invoices_month', 20),
  ('starter', 'max_users', 3),         ('starter', 'max_invoices_month', 100),
  ('professional', 'max_users', 10),   ('professional', 'max_invoices_month', 1000),
  ('enterprise', 'max_users', NULL),   ('enterprise', 'max_invoices_month', NULL)
) AS f(plan, code, lim) ON f.plan = p.code;
--> statement-breakpoint
INSERT INTO plan_features (plan_id, feature_code, feature_limit, enabled)
SELECT id, 'custom_reports', NULL, code = 'enterprise' FROM subscription_plans;
--> statement-breakpoint

-- Existing businesses start a trial from today (tenant timezone).
INSERT INTO subscriptions (tenant_id, plan_id, status, start_date, trial_end_date,
                           current_period_start, current_period_end)
SELECT t.id, p.id, 'trialing',
       (now() AT TIME ZONE t.timezone)::date,
       (now() AT TIME ZONE t.timezone)::date + p.trial_days,
       (now() AT TIME ZONE t.timezone)::date,
       (now() AT TIME ZONE t.timezone)::date + p.trial_days
FROM tenants t CROSS JOIN subscription_plans p
WHERE p.code = 'trial'
  AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.tenant_id = t.id);
