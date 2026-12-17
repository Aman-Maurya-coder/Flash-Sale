@echo off
set STOCK=%1
if "%STOCK%"=="" set STOCK=500

echo Resetting Flash-Sale environment (stock = %STOCK%)...

echo [1/4] Flushing Valkey...
docker exec flashsale_valkey valkey-cli FLUSHALL

echo [2/4] Setting Valkey stock:cup to %STOCK%...
docker exec flashsale_valkey valkey-cli SET stock:cup %STOCK%

echo [3/4] Truncating Postgres orders and resetting cup stock to %STOCK%...
docker exec flashsale_pg psql -U admin -d flashsale -c "TRUNCATE TABLE orders RESTART IDENTITY; UPDATE items SET quantity = %STOCK% WHERE item = 'cup';"

echo [4/4] Verifying state...
docker exec flashsale_valkey valkey-cli GET stock:cup
docker exec flashsale_pg psql -U admin -d flashsale -c "SELECT item, quantity FROM items WHERE item = 'cup'; SELECT COUNT(*) AS orders_count FROM orders;"

echo Reset complete!