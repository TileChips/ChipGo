// KLayout-linked regression probe. GPL-2.0-or-later, as the upstream API.
#include "dbHierNetworkProcessor.h"
#include "dbPolygon.h"
#include <chrono>
#include <iostream>
#include <stdexcept>

int main() {
  for (int count : {1000, 8000, 32000}) {
    db::connected_clusters<db::PolygonRef> original, batch;
    std::vector<db::ClusterInstance> edits;
    for (int i=0; i<count; ++i) {
      db::ClusterInstance instance(1, 0, db::ICplxTrans(db::Trans(db::Vector(i,0))), 0);
      original.add_connection(1,instance);
      batch.add_connection(1,instance);
      edits.push_back(instance);
      // Exercise existing destination keys in both the same and other parents.
      if (i%3==0) {
        db::ClusterInstance replacement(2,instance);
        original.add_connection(i%2+1,replacement);
        batch.add_connection(i%2+1,replacement);
      }
    }
    auto start=std::chrono::steady_clock::now();
    for (const auto &instance:edits) original.rename_connection(instance,2);
    auto split=std::chrono::steady_clock::now();
    batch.rename_connections(edits,2);
    auto end=std::chrono::steady_clock::now();
    for (int parent : {1,2}) {
      auto left=original.connections_for_cluster(parent);
      auto right=batch.connections_for_cluster(parent);
      if(left.size()!=right.size())throw std::runtime_error("Connection count differs");
      auto l=left.begin(),r=right.begin();
      for(;l!=left.end();++l,++r)if(!(*l==*r))throw std::runtime_error("Connection differs");
    }
    std::cout << "{\"instances\":" << count
      << ",\"original_seconds\":" << std::chrono::duration<double>(split-start).count()
      << ",\"batched_seconds\":" << std::chrono::duration<double>(end-split).count()
      << ",\"connections_equal\":true}" << std::endl;
  }
}
