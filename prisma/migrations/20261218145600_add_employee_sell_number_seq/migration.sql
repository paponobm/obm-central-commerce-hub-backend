-- Permanent numbers for Employee Sell orders (ES-001, ES-002, ...) — same
-- idea as cash_sell_number_seq, never converted into a real OBM-#### number
-- later since an Employee Sell order is already final the moment it's
-- created.
CREATE SEQUENCE IF NOT EXISTS employee_sell_number_seq START WITH 1;
