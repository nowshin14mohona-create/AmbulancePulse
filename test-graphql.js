fetch("https://ambulance-backend-production-a0beb1db.up.railway.app/graphql", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    query: '{ __type(name: "Query") { fields { name } } }'
  })
})
.then(async r => {
  console.log("HTTP STATUS:", r.status);
  console.log(await r.text());
})
.catch(console.error);
