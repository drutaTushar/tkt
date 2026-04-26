
# Ojbectives of cc-ticket-system
1. Use `yad` for Ticket input so that user can do his work right inside cc
2. Save ticket data in text (preferably JSON) format so that it can travel in git commits alongside the code
3. Also need a system that can conver these text/json records into DB - this can allow us to query the database
4. Database gets synced iwth text records. This would make text record to be LOG instead of pure db rows
5. Binary (using Bunjs) that allows claude code to query database, insert rows (both text LOG and db)
6. We may need simple reporting system - query output that takes parameters and generates markdwon reports