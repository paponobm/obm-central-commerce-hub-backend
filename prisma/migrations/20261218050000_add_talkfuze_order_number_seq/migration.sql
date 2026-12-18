-- Temporary numbers for Talkfuze orders before approval, same idea as
-- web_order_number_seq — the OBM number is only assigned when the order is
-- approved and moves to Pending.
CREATE SEQUENCE IF NOT EXISTS talkfuze_order_number_seq START WITH 1;
