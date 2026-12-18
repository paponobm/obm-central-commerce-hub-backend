-- Permanent numbers for Cash Sell orders (CS-001, CS-002, ...) — unlike
-- web_order_number_seq/talkfuze_order_number_seq this is never converted
-- into a real OBM-#### number later, since a Cash Sell order is already
-- final the moment it's created.
CREATE SEQUENCE IF NOT EXISTS cash_sell_number_seq START WITH 1;
